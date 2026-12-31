'use strict';
/**
 * Consumo de internet del sitio, para decidir cuándo ampliar el plan con el proveedor.
 *
 * Cada minuto el router informa los contadores de la interfaz por donde sale a internet (solo lectura: no crea ni cambia nada en él).
 * Aquí se convierten en datos por hora, en hora de Colombia: bajada, subida, pico de un minuto, clientes conectados y tiempo con el plan
 * casi lleno. Un documento por mes, `telemetry/internet_AAAA-MM`: una lectura por arranque y unas 96 escrituras al día.
 * ENABLE_INTERNET_USAGE=false deja de preguntar. INTERNET_DOWN_MBPS es la bajada contratada (100 si no está).
 */
const EVERY_MS = 60_000, SAVE_MS = 15 * 60_000, RETRY_MS = 5 * 60_000;
const FIRST_MS = 2 * 60_000; // al publicar, la instancia anterior guarda su última suma antes de que esta la retome
const MAX_STEP_SEC = 180;    // con un salto mayor (corte, reinicio) se suman los datos, pero no se calcula velocidad
const MAX_MBPS = 2000, FULL = 0.8, BUSY_SEC = 30 * 60, OFFSET_MS = 5 * 3600_000, CACHE_MS = 10 * 60_000;
const [RX, TX, PEAK, PEAK_UP, USERS, SEC, FULL_SEC] = [0, 1, 2, 3, 4, 5, 6];
const MONTH = /^20\d{2}-(0[1-9]|1[0-2])$/;

const enabled = () => String(process.env.ENABLE_INTERNET_USAGE || 'true').toLowerCase() !== 'false';
const planMbps = () => { const n = Number(process.env.INTERNET_DOWN_MBPS); return n > 0 && n <= 10_000 ? n : 100; };
const local = (ms) => new Date(ms - OFFSET_MS).toISOString();
const path = (month) => `/telemetry/internet_${month}`;
const previous = (month) => { const d = new Date(`${month}-15T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() - 1); return d.toISOString().slice(0, 7); };

function buildInternetReport({ apiBase, token }) {
  if (!/^https?:\/\/[A-Za-z0-9.:-]+$/.test(apiBase || '') || !/^[A-Za-z0-9._~+/=-]{8,256}$/.test(token || '')) throw new Error('Configuración incompatible');
  return [
    '# ROYOTA consumo de internet',
    ':do {',
    '  :local royW ""; :local royS 1',
    // La interfaz de la ruta de salida activa (sirve igual con cable directo o PPPoE); si no se puede leer, ether1.
    '  :do { :foreach royR in=[/ip route find where dst-address="0.0.0.0/0" and active] do={ :if ($royW = "") do={',
    '    :local royG [:tostr [/ip route get $royR immediate-gw]]; :local royP [:find $royG "%"]',
    '    :if ([:typeof $royP] = "num") do={ :set royG [:pick $royG ($royP + 1) [:len $royG]] }',
    '    :if ([:len [/interface find where name=$royG]] = 1) do={ :set royW $royG }',
    '  } } } on-error={}',
    '  :if ($royW = "") do={ :set royW "ether1"; :set royS 0 }',
    '  :local royI [/interface find where name=$royW]',
    `  /tool fetch url=("${apiBase}/api/mikrotik/sync/internet?r=" . [/interface get $royI rx-byte] . "&t=" . [/interface get $royI tx-byte] . "&u=" . [/system resource get uptime] . "&c=" . [:len [/ip hotspot active find]] . "&s=" . $royS) http-header-field="X-Sync-Token:${token}" check-certificate=yes output=none`,
    '} on-error={}',
  ].join('\n') + '\n';
}

/** r y t: bytes bajados y subidos desde el arranque; u: tiempo encendido; c: clientes conectados; s: 1 si se halló la ruta de salida. */
function parseInternetReport(query, parseUptimeSec) {
  const num = (v, digits) => { if (typeof v !== 'string' || !new RegExp(`^\\d{1,${digits}}$`).test(v)) throw new Error('Reporte inválido'); return Number(v); };
  const up = typeof query.u === 'string' && query.u.length <= 32 ? parseUptimeSec(query.u) : null;
  if (up === null || !/^[01]$/.test(query.s)) throw new Error('Reporte inválido');
  return { rx: num(query.r, 15), tx: num(query.t, 15), up, users: num(query.c, 4), route: query.s === '1' };
}

const emptyHour = () => [0, 0, 0, 0, 0, 0, 0];
function join(a, b) {
  const out = emptyHour();
  for (let i = 0; i < out.length; i++) { const x = Number(a[i]) || 0, y = Number(b[i]) || 0; out[i] = i >= PEAK && i <= USERS ? Math.max(x, y) : x + y; }
  return out;
}
function joinDays(a, b) {
  const out = {};
  for (const src of [a, b]) for (const [day, hours] of Object.entries(src || {})) {
    out[day] = out[day] || {};
    for (const [h, v] of Object.entries(hours)) out[day][h] = out[day][h] ? join(out[day][h], v) : v.slice();
  }
  return out;
}

function summarizeDay(day, hours) {
  let total = emptyHour(), peakHour = null, top = -1;
  for (const h of Object.keys(hours).sort()) {
    if (hours[h][PEAK] > top) { top = hours[h][PEAK]; peakHour = Number(h); }
    total = join(total, hours[h]);
  }
  return {
    day, down_bytes: total[RX], up_bytes: total[TX], peak_down: total[PEAK], peak_up: total[PEAK_UP], peak_hour: top > 0 ? peakHour : null,
    max_users: total[USERS], measured_min: Math.round(total[SEC] / 60), full_min: Math.round(total[FULL_SEC] / 60),
  };
}

/** Lectura simple de los últimos 7 días con datos: un día cuenta como lleno con 30 minutos o más por encima del 80 % del plan. */
function advise(days, today) {
  const from = new Date(Date.parse(`${today}T12:00:00Z`) - 6 * 86400_000).toISOString().slice(0, 10);
  const week = days.filter((d) => d.day >= from && d.day <= today && d.measured_min > 0);
  const full = week.filter((d) => d.full_min * 60 >= BUSY_SEC).length;
  const level = full >= 3 ? 'ampliar' : full ? 'atencion' : week.length < 3 ? 'midiendo' : 'alcanza';
  return { level, days: week.length, full_days: full };
}

function createInternetUsage({ load, save, paused = () => false }) {
  const st = { last: null, first: null, startedAt: 0, askedAt: 0, savedAt: 0, triedAt: -Infinity, months: new Map(), loaded: new Set(), dirty: new Set(), running: null };
  const cache = new Map();

  function count(prev, cur) {
    const rebooted = cur.up < prev.up;
    const sec = rebooted ? cur.up : cur.up - prev.up;
    const rx = rebooted || cur.rx < prev.rx ? cur.rx : cur.rx - prev.rx, tx = rebooted || cur.tx < prev.tx ? cur.tx : cur.tx - prev.tx;
    if (sec <= 0) return;
    const down = rx * 8 / sec / 1e6, upl = tx * 8 / sec / 1e6;
    if (down > MAX_MBPS || upl > MAX_MBPS) return; // cambió la interfaz medida o el dato no es creíble
    const at = local(cur.at), day = at.slice(0, 10), month = at.slice(0, 7), hour = at.slice(11, 13);
    const step = [rx, tx, 0, 0, cur.users, 0, 0];
    if (sec >= 20 && sec <= MAX_STEP_SEC) {
      step[PEAK] = Math.round(down * 10) / 10; step[PEAK_UP] = Math.round(upl * 10) / 10;
      step[SEC] = sec; step[FULL_SEC] = down >= planMbps() * FULL ? sec : 0;
    }
    st.months.set(month, joinDays(st.months.get(month), { [day]: { [hour]: step } }));
    st.dirty.add(month);
  }

  const parse = (doc) => { try { return JSON.parse(doc?.days_json || '{}'); } catch (_) { return {}; } };

  async function persist(now) {
    if (paused()) return;
    for (const month of [...st.dirty]) {
      if (!st.loaded.has(month)) {
        const doc = await load(path(month)); // si falla no se guarda: así no se pisa lo que ya había
        if (doc) {
          st.months.set(month, joinDays(parse(doc), st.months.get(month)));
          let old = null; try { old = JSON.parse(doc.last_json || 'null'); } catch (_) {}
          if (old && st.first && old.at < st.first.at && local(st.first.at).startsWith(month)) count(old, st.first); // lo que pasó mientras el servidor reiniciaba
        }
        st.loaded.add(month);
      }
      st.dirty.delete(month);
      try {
        await save(path(month), { month, days_json: JSON.stringify(st.months.get(month)), last_json: JSON.stringify(st.last), route_found: Boolean(st.last?.route), saved_at: new Date(now).toISOString() });
      } catch (e) { st.dirty.add(month); throw e; }
    }
    st.savedAt = now;
    const current = local(now).slice(0, 7);
    for (const month of [...st.months.keys()]) if (month !== current && !st.dirty.has(month)) { st.months.delete(month); st.loaded.delete(month); cache.delete(month); }
  }
  /** Una vuelta a la vez; nunca lanza: medir no debe afectar las ventas. */
  function tick(now) {
    st.triedAt = now;
    if (!st.running) st.running = persist(now).catch((e) => console.warn('[Internet] Firestore:', e.code || e.message)).finally(() => { st.running = null; });
    return st.running;
  }

  return {
    due(now = Date.now()) { if (!enabled() || now - st.askedAt < EVERY_MS) return false; st.askedAt = now; return true; },
    observe(report, now = Date.now()) {
      const cur = { ...report, at: now };
      if (st.last && now - st.last.at < 20_000) return Promise.resolve();
      if (!st.first) { st.first = cur; st.startedAt = now; } else count(st.last, cur);
      st.last = cur;
      const wait = st.savedAt ? now - st.savedAt >= SAVE_MS : now - st.startedAt >= FIRST_MS;
      return wait && now - st.triedAt >= Math.min(RETRY_MS, SAVE_MS) ? tick(now) : Promise.resolve();
    },
    flush(now = Date.now()) {
      if (!st.savedAt || !st.dirty.size) return Promise.resolve();
      return Promise.race([tick(now), new Promise((r) => { setTimeout(r, 1500); })]);
    },
    async month(asked, now = Date.now()) {
      const today = local(now).slice(0, 10), current = today.slice(0, 7), month = MONTH.test(asked || '') && asked <= current ? asked : current;
      const read = async (m) => {
        if (st.loaded.has(m)) return st.months.get(m) || {};
        let hit = cache.get(m);
        if (!hit || now - hit.at >= CACHE_MS) { hit = { at: now, days: paused() ? {} : parse(await load(path(m))) }; if (!paused()) cache.set(m, hit); }
        return joinDays(hit.days, st.months.get(m));
      };
      const list = async (m) => { const d = await read(m); return Object.keys(d).sort().map((k) => summarizeDay(k, d[k])); };
      const days = await list(month);
      const recent = [...(Number(today.slice(8)) < 7 ? await list(previous(current)) : []), ...(month === current ? days : await list(current))];
      return {
        month, today, plan_mbps: planMbps(), enabled: enabled(), days, advice: advise(recent, today),
        last_at: st.last ? new Date(st.last.at).toISOString() : null, route_found: st.last ? st.last.route : null,
      };
    },
  };
}

let _shared = null;
function shared() {
  if (!_shared) {
    const store = require('./firestore-store'), client = require('./firestore-client');
    _shared = createInternetUsage({
      load: (p) => store.getDoc(p), save: (p, data) => store.setDoc(p, data),
      paused: () => !client.hasServiceAccount() || client.isFirestoreQuotaBackoffActive(),
    });
  }
  return _shared;
}
const flushInternetUsage = () => (_shared ? _shared.flush() : Promise.resolve());

module.exports = { buildInternetReport, parseInternetReport, createInternetUsage, internetUsage: shared, flushInternetUsage };
