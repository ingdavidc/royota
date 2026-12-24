'use strict';
/**
 * Recarga de fichas tras un reinicio del router.
 *
 * Si el router no pudo guardar su configuración (flash llena), al reiniciar vuelve a una copia vieja: pierde las fichas
 * creadas después y recupera las que ya se habían quitado. El servidor detecta el reinicio por el uptime que envía cada
 * SYNC (la hora de arranque calculada avanza) y reenvía, en tandas, el alta IDEMPOTENTE de las fichas vigentes
 * (buildVerifiedCreate no modifica una ficha existente) y la baja de las vencidas o anuladas. Hace dos pasadas: al
 * detectar el reinicio y 10 min después. Las fichas activas se recrean solo con el tiempo que les queda.
 */
const { buildVerifiedCreate } = require('./mikrotik-verified-create');
const { buildBindingUpsert, REGEX_MAC, REGEX_IPV4, TYPES } = require('./mikrotik-binding-line');

const BOOT_DOC = '/telemetry/mikrotik_boot';
const SECOND_PASS_MS = 10 * 60_000;
const BOOT_TOLERANCE_MS = 120_000;
const SILENCE_MS = 15_000; // un arranque siempre deja al menos este silencio entre dos SYNC
const CHUNK = 80;
const REGEX_CODE = /^[A-Z0-9][A-Z0-9_-]{2,23}$/;
const REGEX_DUR = /^[1-9]\d{0,5}[mhd]$/;
const VALID = ['available', 'sold', 'active'];
const INVALID = ['expired', 'revoked'];

/** Uptime de RouterOS ("04:27:34", "1d02:03:04", "2w3d04:05:06" o "4h27m34s") a segundos; null si no se entiende. */
function parseUptimeSec(raw) {
  const s = String(raw || '').trim();
  let m = /^(?:(\d+)w)?(?:(\d+)d)?(\d{1,2}):(\d{2}):(\d{2})$/.exec(s);
  if (m) return (+(m[1] || 0)) * 604800 + (+(m[2] || 0)) * 86400 + (+m[3]) * 3600 + (+m[4]) * 60 + (+m[5]);
  m = /^(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(s);
  if (m && s) return (+(m[1] || 0)) * 604800 + (+(m[2] || 0)) * 86400 + (+(m[3] || 0)) * 3600 + (+(m[4] || 0)) * 60 + (+(m[5] || 0));
  return null;
}

function createState() {
  return { loaded: false, bootAt: null, passes: [], lines: null, loading: false, passNo: 0, bindings: [], lastUp: null, seenAt: 0 };
}

const removeLines = (code) => [
  `:do { /ip hotspot active remove [find user="${code}"] } on-error={}`,
  `:do { /ip hotspot cookie remove [find user="${code}"] } on-error={}`,
  `:do { /system scheduler remove [find where name="exp-${code}"] } on-error={}`,
  `:do { /ip hotspot user remove [find name="${code}"] } on-error={}`,
].join('\n');

function commentFor(v) {
  const code = String(v.code || '');
  const plan = String(v.plan_name || '').replace(/[^A-Za-z0-9 _.-]/g, '').slice(0, 24).trim();
  if (code.startsWith('WSP-')) return v.is_sold ? 'WSP-SOLD recarga' : `WSP-POOL ${plan}`.trim();
  return v.batch_id ? 'Royota Cloud Lote' : 'Ficha Portal';
}

/**
 * Líneas RSC de una pasada. deps: { isExpired, resolveProfile, plansById }.
 * Devuelve { lines, creates, removes, skipped }.
 */
function buildResyncLines(vouchers, deps, now = Date.now()) {
  const out = { lines: [], creates: 0, removes: 0, skipped: 0 };
  const seen = new Set();
  for (const v of vouchers) {
    const code = String(v.code || v._id || '').trim().toUpperCase();
    if (!REGEX_CODE.test(code) || seen.has(code) || code.startsWith('P') && /^P[A-Z0-9]{10}$/.test(code)) { out.skipped++; continue; }
    seen.add(code);
    const expired = INVALID.includes(v.status) || (v.status === 'active' && deps.isExpired(v, now));
    if (expired) { out.lines.push(removeLines(code)); out.removes++; continue; }
    if (!VALID.includes(v.status)) { out.skipped++; continue; }
    const plan = deps.plansById.get(String(v.plan_id || '')) || { name: v.plan_name, speed_limit: v.speed_limit, duration: v.duration };
    const profile = deps.resolveProfile(plan);
    let duration = String(v.duration || plan.duration || '');
    if (v.status === 'active' && v.expires_at) {
      const left = Date.parse(v.expires_at) - now;
      if (Number.isFinite(left)) duration = `${Math.max(1, Math.ceil(left / 60_000))}m`;
    }
    if (!profile || profile === 'default' || !REGEX_DUR.test(duration)) { out.skipped++; continue; }
    try {
      out.lines.push(`:do { ${buildVerifiedCreate({ code, profile, duration, comment: commentFor(v) })} } on-error={}`);
      out.creates++;
    } catch (_) { out.skipped++; }
  }
  return out;
}

/**
 * Recarga tras reinicio. deps: { getDoc, setDoc, runQuery, getPlansLive, isExpired, resolveProfile, log }.
 */
const MAX_BINDINGS = 100;
const COMMENT_BAD = /["$\\[\]{};\r\n\t\x00-\x1f\x7f]/g;
const cleanComment = (c) => String(c || '').replace(COMMENT_BAD, ' ').replace(/\s+/g, ' ').trim().slice(0, 64) || 'Dispositivo Exento';

/**
 * Altas de los ip-binding que el router tenía antes de reiniciarse (última lista reportada).
 * Solo crea o ajusta la entrada exacta (MAC + IP, o MAC sin IP); no borra nada ni confirma (sin ACK).
 * Omite los desactivados, los que no tienen MAC y los datos inválidos.
 */
function buildBindingLines(items) {
  const out = [];
  const seen = new Set();
  for (const b of Array.isArray(items) ? items : []) {
    if (!b || b.disabled) continue;
    const mac = String(b.mac || '').trim().toUpperCase();
    const address = String(b.address || '').trim();
    const type = String(b.type || '').trim();
    if (!REGEX_MAC.test(mac) || (address && !REGEX_IPV4.test(address)) || !TYPES.includes(type)) continue;
    const key = mac + '|' + address;
    if (seen.has(key)) continue;
    seen.add(key);
    try { out.push(buildBindingUpsert({ mac, type, address, comment: cleanComment(b.comment), ackVar: null })); } catch (_) { continue; }
    if (out.length >= MAX_BINDINGS) break;
  }
  return out;
}

function createRebootResync(deps) {
  const st = createState();
  const log = deps.log || (() => {});

  async function load() {
    if (st.loaded) return;
    st.loaded = true;
    try { const d = await deps.getDoc(BOOT_DOC); if (d && d.boot_at) st.bootAt = Date.parse(d.boot_at) || null; } catch (_) { /* sin dato previo */ }
  }

  /** Llamar en cada SYNC con el uptime recibido. Devuelve true si detecta un reinicio. */
  async function observe(uptimeRaw, now = Date.now()) {
    const up = parseUptimeSec(uptimeRaw);
    if (up === null) return false;
    await load();
    const bootAt = now - up * 1000;
    // Dos apagones seguidos caen dentro de la tolerancia: se notan porque el tiempo encendido retrocede después de un silencio.
    const again = st.lastUp !== null && up + 15 < st.lastUp && now - st.seenAt >= SILENCE_MS;
    st.lastUp = up;
    st.seenAt = now;
    if (st.bootAt === null) {
      st.bootAt = bootAt;
      deps.setDoc(BOOT_DOC, { boot_at: new Date(bootAt).toISOString(), seen_at: new Date(now).toISOString() }, { merge: true }).catch(() => {});
      return false;
    }
    if (bootAt - st.bootAt <= BOOT_TOLERANCE_MS && !again) return false;
    const before = bootAt - st.bootAt < SECOND_PASS_MS ? st.bindings : [];
    st.bootAt = bootAt;
    st.passes = [now, now + SECOND_PASS_MS];
    st.lines = null;
    st.passNo = 0;
    // La lista de dispositivos se guarda ahora, antes de que el router reporte la de su configuración vieja.
    st.bindings = [];
    if (deps.getRouterBindings) {
      try { st.bindings = (await deps.getRouterBindings()) || []; } catch (_) { st.bindings = []; }
      if (before.length > st.bindings.length) st.bindings = before; // en el segundo apagón, el router pudo alcanzar a reportar su lista vieja
    }
    log(`[Recarga] reinicio del router detectado (arranque ${new Date(bootAt).toISOString()}); recargando fichas`);
    deps.setDoc(BOOT_DOC, { boot_at: new Date(bootAt).toISOString(), detected_at: new Date(now).toISOString(), resync_pending: true }, { merge: true }).catch(() => {});
    return true;
  }

  async function loadVouchers() {
    const q = (statuses) => deps.runQuery({ from: [{ collectionId: 'vouchers' }], where: { fieldFilter: { field: { fieldPath: 'status' }, op: 'IN', value: { arrayValue: { values: statuses.map((s) => ({ stringValue: s })) } } } }, limit: 5000 });
    const [valid, invalid, plans] = await Promise.all([q(VALID), q(INVALID), deps.getPlansLive()]);
    const plansById = new Map((plans || []).map((p) => [String(p.id), p]));
    return { vouchers: [...valid, ...invalid], plansById };
  }

  /** Siguiente tanda (o ''), para añadir a la respuesta del SYNC. */
  async function nextChunk(now = Date.now()) {
    if (!st.lines) {
      if (!st.passes.length || st.passes[0] > now || st.loading) return '';
      st.loading = true;
      try {
        const { vouchers, plansById } = await loadVouchers();
        const r = buildResyncLines(vouchers, { isExpired: deps.isExpired, resolveProfile: deps.resolveProfile, plansById }, now);
        const bl = buildBindingLines(st.bindings);
        st.lines = bl.concat(r.lines);
        st.passNo += 1;
        log(`[Recarga] pasada ${st.passNo}: ${bl.length} dispositivos, ${r.creates} altas, ${r.removes} bajas, ${r.skipped} omitidas`);
      } catch (e) {
        log(`[Recarga] no se pudo preparar: ${e.message}`);
        st.passes[0] = now + 60_000; // reintento en 1 min
        return '';
      } finally { st.loading = false; }
    }
    const chunk = st.lines.splice(0, CHUNK);
    if (!st.lines.length) {
      st.lines = null;
      st.passes.shift();
      if (!st.passes.length) deps.setDoc(BOOT_DOC, { resync_pending: false, resync_done_at: new Date(now).toISOString() }, { merge: true }).catch(() => {});
    }
    return chunk.length ? `# ROYOTA recarga tras reinicio\n${chunk.join('\n')}\n` : '';
  }

  return { observe, nextChunk, _state: st };
}

module.exports = { parseUptimeSec, buildResyncLines, buildBindingLines, createRebootResync, CHUNK, SECOND_PASS_MS };
