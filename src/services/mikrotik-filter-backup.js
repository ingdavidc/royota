'use strict';
/**
 * Copia en la nube de las reglas fijas del cortafuegos del router, y su reposición si un apagón las borra.
 *
 * Por qué: con el disco lleno, el router deja a medias lo que guarda. Medido en CHR 7.25.1 el 24 dic: si la luz se va en
 * ese momento, 2 de cada 5 veces arranca con /ip firewall filter vacío, salvo la primera regla (las demás tablas quedan
 * bien). Se pierden la protección del router, el aislamiento entre clientes y los límites del acceso de pago.
 *
 *  1) Copia: con el router tranquilo se le pide la lista (solo lectura), una vez al día. Se guarda en /router_backup/filter,
 *     un documento que solo lee el servidor. No incluye las reglas de los equipos autorizados: el servidor las rehace solo.
 *     Una lista a la que le faltan reglas de la copia no la reemplaza; queda aparte, en /router_backup/filter_otra.
 *  2) Reposición: tras cada arranque del router, antes de la recarga de fichas, se pide la lista y se compara. Lo que falte
 *     se vuelve a crear en su lugar. El router comprueba que su lista no haya cambiado, así que un envío repetido no duplica.
 *
 * Solo repone después de un arranque: si alguien borra una regla a mano, se informa y no se toca. Nunca borra ni cambia
 * reglas. Si el servidor envía un cambio de reglas (acceso de pago, protección), la copia se descarta y se toma otra.
 * ENABLE_FILTER_BACKUP=false lo apaga.
 */

const crypto = require('crypto');
const { EXEMPT_PREFIX } = require('./mikrotik-router-health');

const DOC = '/router_backup/filter';
const DOC_OTHER = '/router_backup/filter_otra';
const MAX_RULES = 200;
const MAX_REPORT = 60_000; // http-data del router admite 64 KB
const RESEND_MS = 60_000;
const MAX_ROUNDS = 3; // reposiciones por arranque
const MAX_SENDS = 10; // envíos seguidos sin respuesta antes de dejarlo para el día siguiente
const HOLD_MS = 120_000; // lo que espera la recarga de fichas a que se comparen las reglas
const REFRESH_MS = 24 * 60 * 60_000;
const RETRY_MS = 10 * 60_000;

const enabled = () => String(process.env.ENABLE_FILTER_BACKUP || 'true').toLowerCase() !== 'false';

// Propiedades de /ip firewall filter que se copian. Lo que no esté aquí invalida la copia: mejor ninguna que una distinta.
const PROPS = new Set(('action address-list address-list-timeout chain comment connection-bytes connection-limit connection-mark connection-nat-state '
  + 'connection-rate connection-state connection-type content disabled dscp dst-address dst-address-list dst-address-type dst-limit dst-port fragment '
  + 'hotspot hw-offload icmp-options in-bridge-port in-bridge-port-list in-interface in-interface-list ingress-priority ipsec-policy ipv4-options jump-target '
  + 'layer7-protocol limit log log-prefix nth out-bridge-port out-bridge-port-list out-interface out-interface-list packet-mark packet-size '
  + 'per-connection-classifier port priority protocol psd random reject-with routing-mark src-address src-address-list src-address-type '
  + 'src-mac-address src-port tcp-flags tcp-mss time tls-host ttl').split(' '));
// Datos que el router agrega solo.
const IGNORE = new Set(['.id', '.nextid', 'bytes', 'packets', 'dynamic', 'invalid', 'about', '.about', 'creation-time']);

function assertSafe(apiBase, token) {
  if (!/^https:\/\/[A-Za-z0-9.-]+(:\d{2,5})?$/.test(String(apiBase || ''))) throw new Error('URL base inválida');
  if (!/^[A-Za-z0-9._~+/=-]{8,256}$/.test(String(token || ''))) throw new Error('Token inválido');
}

/** RSC de solo lectura: envía las reglas fijas, una por línea en JSON, y al final cuántas son. */
function buildReport(apiBase, token) {
  assertSafe(apiBase, token);
  return [
    '# ROYOTA copia de las reglas del cortafuegos (solo lectura)',
    ':do {',
    '  :local o "v1\\n"; :local n 0',
    `  :foreach i in=[/ip firewall filter find where dynamic=no and !(comment~"^${EXEMPT_PREFIX}")] do={`,
    `    :if ($n < ${MAX_RULES}) do={ :set o ($o . [:serialize to=json options=json.no-string-conversion [/ip firewall filter get $i]] . "\\n") }`,
    '    :set n ($n + 1)',
    '  }',
    '  :set o ($o . "FIN " . $n)',
    `  :if ([:len $o] < ${MAX_REPORT}) do={ /tool fetch url="${apiBase}/api/mikrotik/sync/filter-report" http-method=post http-header-field="Content-Type:text/plain,X-Sync-Token:${token}" http-data=$o check-certificate=yes output=none }`,
    '} on-error={}',
  ].join('\n') + '\n';
}

function cleanValue(v) {
  let s;
  if (Array.isArray(v)) s = v.map((x) => String(x)).join(',');
  else if (typeof v === 'boolean') s = v ? 'yes' : 'no';
  else s = String(v);
  if (s === 'true') s = 'yes';
  if (s === 'false') s = 'no';
  if (s.length > 400 || /[\x00-\x1f\x7f]/.test(s)) throw new Error('valor no admitido');
  return s;
}

/** Valida la lista del router. Devuelve las reglas en orden, solo con propiedades conocidas, y sus identificadores; o lanza error si algo no cuadra. */
function parseReport(body) {
  const lines = String(body || '').split(/\r?\n/).filter((l) => l.trim());
  if (lines[0] !== 'v1') throw new Error('formato desconocido');
  const end = /^FIN (\d{1,5})$/.exec(lines[lines.length - 1] || '');
  if (!end || Number(end[1]) !== lines.length - 2 || lines.length - 2 > MAX_RULES) throw new Error('lista incompleta');
  const ids = [];
  const rules = lines.slice(1, -1).map((l) => {
    const raw = JSON.parse(l);
    if (raw.dynamic === true || raw.dynamic === 'true') throw new Error('regla dinámica');
    if (!/^\*[0-9A-F]{1,8}$/.test(raw['.id'] || '')) throw new Error('regla sin identificador');
    ids.push(raw['.id']);
    const rule = {};
    for (const k of Object.keys(raw).sort()) {
      if (IGNORE.has(k)) continue;
      if (!PROPS.has(k)) throw new Error(`propiedad desconocida: ${k.slice(0, 40)}`);
      rule[k] = cleanValue(raw[k]);
    }
    if (rule.disabled === 'no') delete rule.disabled;
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(rule.chain || '') || !/^[a-z0-9-]{3,40}$/.test(rule.action || '')) throw new Error('regla sin cadena o acción');
    return rule;
  });
  return { rules, ids };
}

const quote = (s) => `"${String(s).replace(/[\\"$]/g, (c) => '\\' + c).replace(/\?/g, '\\?')}"`;
const line = (rule) => `add ${Object.keys(rule).map((k) => `${k}=${quote(rule[k])}`).join(' ')}`;

/** Qué reponer y dónde: cada regla que falta va antes de la siguiente de la copia que el router sí conserva. */
function planRestore(copy, now) {
  const left = new Map(); // regla -> identificadores que tiene en el router, en orden
  now.rules.forEach((r, i) => { const k = keyOf(r); if (!left.has(k)) left.set(k, []); left.get(k).push(now.ids[i]); });
  const here = copy.map((r) => (left.get(keyOf(r)) || []).shift() || null);
  const plan = [];
  let before = null;
  for (let i = copy.length - 1; i >= 0; i -= 1) {
    if (here[i]) before = here[i];
    else plan.unshift({ rule: copy[i], before });
  }
  return plan;
}

/** RSC que vuelve a crear lo que falta, solo si el router sigue con las mismas `count` reglas que informó. */
function buildRestore(plan, count, apiBase, token) {
  assertSafe(apiBase, token);
  if (!plan.length || plan.length > MAX_RULES || !Number.isInteger(count)) throw new Error('nada que reponer');
  const total = `[:len [/ip firewall filter find where dynamic=no and !(comment~"^${EXEMPT_PREFIX}")]]`;
  return [
    '# ROYOTA reponer las reglas del cortafuegos que borró un apagón',
    ':do {',
    `  :local a ${total}; :local e 0`,
    `  :if ($a = ${count}) do={`,
    // En orden: con una parte ya creada, el router nunca queda más cerrado que con la lista completa.
    ...plan.map((p) => `    :do { /ip firewall filter ${line(p.rule)}${p.before ? ` place-before=${p.before}` : ''} } on-error={ :set e ($e + 1) }`),
    '  }',
    `  /tool fetch url=("${apiBase}/api/mikrotik/sync/filter-restored?a=" . $a . "&n=" . ${total} . "&e=" . $e) http-header-field="X-Sync-Token:${token}" check-certificate=yes output=none`,
    '} on-error={}',
  ].join('\n') + '\n';
}

const keyOf = (rule) => JSON.stringify(rule);
const hashOf = (rules) => crypto.createHash('sha256').update(JSON.stringify(rules)).digest('hex').slice(0, 16);
const CHANGES = /\/ip firewall filter\s*(\n|add\b|remove\b|set\b|move\b|disable\b|enable\b)/;

function createFilterBackup({ getDoc, setDoc, log = () => {}, now: clock = Date.now } = {}) {
  const st = { copy: null, loaded: false, loadingAt: 0, check: false, holdUntil: 0, rounds: 0, plan: null, count: 0, sentAt: 0, sends: 0, reportAt: 0, reportSentAt: 0, status: '', restoredAt: '', restored: 0 };

  /** Trae la copia guardada (una vez por arranque del servidor). */
  async function load(now = clock()) {
    if (!enabled() || st.loaded || (st.loadingAt && now - st.loadingAt < 30_000)) return;
    st.loadingAt = now;
    try {
      const d = await getDoc(DOC);
      const rules = d && d.rules_json && !d.stale ? JSON.parse(d.rules_json) : [];
      if (rules.length && !st.copy) st.copy = { rules, savedAt: d.saved_at || '' };
      st.loaded = true;
    } catch (e) { log(`[Reglas] no se pudo leer la copia: ${e.message}`); }
  }

  /** El router acaba de arrancar: hay que comparar sus reglas con la copia antes de seguir. */
  function onReboot(now = clock()) {
    if (enabled()) Object.assign(st, { check: true, holdUntil: now + HOLD_MS, rounds: 0, sends: 0, plan: null, sentAt: 0, reportAt: 0, reportSentAt: 0 });
  }

  /** true mientras lo demás deba esperar (máximo 2 min desde el arranque o desde que empezó a reponer). */
  const busy = (now = clock()) => enabled() && Boolean(st.copy) && (st.check || Boolean(st.plan)) && now < st.holdUntil;

  /** Volvió la configuración vieja con las reglas repetidas: primero se limpia (tarda minutos) y después se compara. */
  const release = () => { st.holdUntil = 0; };

  /** Lo que toca enviar en este SYNC, o ''. `ready`: la revisión del disco terminó. `idle`: además no viaja nada más pesado. */
  function nextRsc({ apiBase, token, ready, idle }, now = clock()) {
    if (!enabled() || !st.loaded || !ready) return '';
    if (st.plan) {
      if (st.sentAt && now - st.sentAt < RESEND_MS) return '';
      if (st.sends >= MAX_SENDS) return giveUp('el router no confirmó la reposición de las reglas', now);
      st.sends += 1;
      st.sentAt = now;
      return buildRestore(st.plan, st.count, apiBase, token);
    }
    const urgent = st.check && st.copy;
    if (urgent ? (st.reportSentAt && now - st.reportSentAt < RESEND_MS) : (!idle || (st.reportAt && now - st.reportAt < REFRESH_MS) || (st.reportSentAt && now - st.reportSentAt < RETRY_MS))) return '';
    if (urgent && st.sends >= MAX_SENDS) return giveUp('el router no envió la lista de reglas', now);
    if (urgent) st.sends += 1;
    st.reportSentAt = now;
    return buildReport(apiBase, token);
  }

  function giveUp(why, now) {
    Object.assign(st, { plan: null, check: false, sends: 0, reportAt: now, status: why });
    log(`[Reglas] ${why}`);
    return '';
  }

  /** Lista recibida del router (parseReport): se compara con la copia. */
  async function onReport(list, now = clock()) {
    if (!enabled()) return;
    st.reportAt = now;
    const plan = st.copy ? planRestore(st.copy.rules, list) : [];
    if (plan.length && st.check && st.rounds < MAX_ROUNDS) {
      Object.assign(st, { plan, count: list.rules.length, sentAt: 0, sends: 0, rounds: st.rounds + 1, holdUntil: now + HOLD_MS, status: `el router arrancó sin ${plan.length} reglas: se reponen` });
      log(`[Reglas] ${st.status}`);
      return;
    }
    st.check = false;
    st.status = plan.length ? `faltan ${plan.length} reglas de la copia` : `copia al día: ${list.rules.length} reglas`;
    log(`[Reglas] ${st.status}`);
    if (!list.rules.length || (st.copy && !plan.length && hashOf(list.rules) === hashOf(st.copy.rules))) return;
    const doc = { rules_json: JSON.stringify(list.rules), count: list.rules.length, hash: hashOf(list.rules), saved_at: new Date(now).toISOString() };
    await setDoc(plan.length ? DOC_OTHER : DOC, doc);
    if (!plan.length) st.copy = { rules: list.rules, savedAt: doc.saved_at };
  }

  /** La lista llegó con algo que no se puede copiar con exactitud: queda a la vista en el reporte. */
  function onInvalid(why, now = clock()) {
    st.reportAt = now;
    st.check = false;
    st.status = `lista no válida: ${String(why).slice(0, 80)}`;
    log(`[Reglas] ${st.status}`);
  }

  /** Resultado de una reposición: a reglas que había, n las que quedaron, e las que el router no aceptó. Después se compara otra vez. */
  function onRestored({ a, n, e }, now = clock()) {
    if (!st.plan) return;
    if (n > a) { st.restored = n - a; st.restoredAt = new Date(now).toISOString(); }
    Object.assign(st, { plan: null, sentAt: 0, sends: 0, reportSentAt: 0, reportAt: 0 });
    log(`[Reglas] había ${a}, quedaron ${n}, con error ${e}`);
  }

  /** El servidor le envía al router un cambio de reglas: la copia deja de servir y se toma otra. */
  async function onCommands(rsc) {
    if (!enabled() || !CHANGES.test(String(rsc || '')) || (st.loaded && !st.copy)) return;
    Object.assign(st, { copy: null, loaded: true, plan: null, check: false, reportAt: 0, reportSentAt: 0, status: 'copia descartada: el servidor cambió reglas' });
    log(`[Reglas] ${st.status}`);
    await setDoc(DOC, { stale: true }, { merge: true });
  }

  const summary = () => ({ filter_backup: st.status, filter_backup_rules: st.copy ? st.copy.rules.length : 0, filter_backup_at: st.copy ? st.copy.savedAt : '', ...(st.restoredAt ? { filter_restored: st.restored, filter_restored_at: st.restoredAt } : {}) });

  return { load, onReboot, release, onReport, onInvalid, onRestored, onCommands, nextRsc, busy, summary, _state: st };
}

function parseRestored(q = {}) {
  const num = (v) => { const s = String(v ?? '').trim(); if (!/^\d{1,6}$/.test(s)) throw new Error('resultado inválido'); return Number(s); };
  return { a: num(q.a), n: num(q.n), e: num(q.e) };
}

module.exports = { createFilterBackup, buildReport, parseReport, planRestore, buildRestore, parseRestored, enabled, DOC, DOC_OTHER, MAX_RULES, RESEND_MS, RETRY_MS, REFRESH_MS, MAX_ROUNDS, MAX_SENDS, HOLD_MS };
