'use strict';
// Pruebas de la recarga de fichas tras un reinicio del router (sin red ni Firestore).
const assert = require('node:assert/strict');
const { parseUptimeSec, buildResyncLines, createRebootResync, CHUNK, SECOND_PASS_MS } = require('../src/services/mikrotik-reboot-resync');

let n = 0;
const ok = (m) => { n++; console.log('OK', m); };

(async () => {
// 1. Uptime.
assert.equal(parseUptimeSec('04:27:34'), 4 * 3600 + 27 * 60 + 34);
assert.equal(parseUptimeSec('1d02:03:04'), 86400 + 2 * 3600 + 3 * 60 + 4);
assert.equal(parseUptimeSec('2w3d04:05:06'), 2 * 604800 + 3 * 86400 + 4 * 3600 + 5 * 60 + 6);
assert.equal(parseUptimeSec('4h27m34s'), 4 * 3600 + 27 * 60 + 34);
assert.equal(parseUptimeSec('45s'), 45);
for (const bad of ['', 'Activo', '12:3', undefined, '1x']) assert.equal(parseUptimeSec(bad), null);
ok('entiende los formatos de uptime de RouterOS y descarta lo demás');

// 2. Líneas de una pasada.
const NOW = Date.parse('2026-12-24T01:00:00Z');
const plansById = new Map([['p5', { id: 'p5', name: 'Plan5h', profile_name: 'perfil-5h', duration: '5h' }]]);
const resolveProfile = (p) => (p.profile_name && p.profile_name !== 'default') ? p.profile_name : (p.name || 'default');
const isExpired = (v) => v.status === 'active' && Date.parse(v.expires_at) <= NOW;
const vouchers = [
  { code: 'ABC123', status: 'available', plan_id: 'p5', duration: '5h', batch_id: 'L1' },
  { code: 'WSP-AB12C', status: 'available', plan_id: 'p5', duration: '5h', plan_name: 'Plan5h' },
  { code: 'ACT001', status: 'active', plan_id: 'p5', duration: '5h', expires_at: new Date(NOW + 90 * 60_000).toISOString(), batch_id: 'L1' },
  { code: 'ACT002', status: 'active', plan_id: 'p5', duration: '5h', expires_at: new Date(NOW - 60_000).toISOString() },
  { code: 'EXP001', status: 'expired' },
  { code: 'REV001', status: 'revoked' },
  { code: 'OLDPL1', status: 'available', plan_id: 'borrado', plan_name: 'Dia', duration: '1d' },
  { code: 'DEF001', status: 'available', plan_id: 'x', plan_name: '', duration: '1h' },
  { code: 'X', status: 'available', plan_id: 'p5', duration: '5h' },
  { code: 'ABC123', status: 'available', plan_id: 'p5', duration: '5h' },
  { code: 'PABCDEFGHIJ', status: 'available', plan_id: 'p5', duration: '5h' },
];
const r = buildResyncLines(vouchers, { isExpired, resolveProfile, plansById }, NOW);
const txt = r.lines.join('\n');
assert.equal(r.creates, 4);
assert.equal(r.removes, 3);
assert.equal(r.skipped, 4);
assert.match(txt, /name="ABC123" password="ABC123" profile="perfil-5h" limit-uptime="5h" comment="Royota Cloud Lote"/);
assert.match(txt, /name="WSP-AB12C"[^\n]*comment="WSP-POOL Plan5h"/);
assert.match(txt, /name="ACT001"[^\n]*limit-uptime="90m"/, 'la ficha activa solo recibe el tiempo que le queda');
assert.match(txt, /name="OLDPL1"[^\n]*profile="Dia" limit-uptime="1d" comment="Ficha Portal"/, 'plan borrado: usa los datos de la ficha');
for (const c of ['ACT002', 'EXP001', 'REV001']) assert.match(txt, new RegExp(`/ip hotspot user remove \\[find name="${c}"\\]`));
assert.doesNotMatch(txt, /name="ACT002" password/);
assert.doesNotMatch(txt, /DEF001|PABCDEFGHIJ|name="X"/);
assert.equal((txt.match(/name="ABC123" password/g) || []).length, 1, 'sin duplicados');
for (const l of r.lines) assert.match(l, /^:do \{[\s\S]*\} on-error=\{\}$/m);
ok('altas idempotentes de las vigentes (activas con su tiempo restante), bajas de vencidas y anuladas, sin duplicados');

// 3. Detección del reinicio y entrega en tandas.
function fakeDeps({ bootDoc = null, many = 250 } = {}) {
  const writes = [];
  const queries = [];
  const store = { doc: bootDoc };
  const list = Array.from({ length: many }, (_, i) => ({ code: `F${String(i).padStart(5, '0')}`, status: 'available', plan_id: 'p5', duration: '5h' }));
  return {
    writes, queries, store,
    deps: {
      getDoc: async () => store.doc,
      setDoc: async (p, d) => { writes.push(d); store.doc = { ...(store.doc || {}), ...d }; },
      runQuery: async (q) => { queries.push(q); const sts = q.where.fieldFilter.value.arrayValue.values.map((v) => v.stringValue); return list.filter((v) => sts.includes(v.status)); },
      getPlansLive: async () => [...plansById.values()],
      isExpired, resolveProfile, log: () => {},
    },
  };
}
const T0 = Date.parse('2026-12-24T00:00:00Z');
{
  const f = fakeDeps();
  const rr = createRebootResync(f.deps);
  assert.equal(await rr.observe('04:00:00', T0), false, 'primera vez: solo registra la hora de arranque');
  assert.equal(f.writes.length, 1);
  assert.equal(await rr.nextChunk(T0), '');
  assert.equal(await rr.observe('04:00:05', T0 + 5_000), false);
  assert.equal(await rr.observe('04:01:30', T0 + 60_000), false, 'variaciones pequeñas no cuentan como reinicio');
  assert.equal(await rr.observe('00:00:40', T0 + 120_000), true, 'el uptime vuelve a empezar: reinicio');
  assert.equal(f.queries.length, 0);
  // Vacía una pasada: devuelve los tamaños de cada tanda.
  const drain = async (t) => { const sizes = []; for (;;) { const c = await rr.nextChunk(t); if (!c) return sizes; sizes.push((c.match(/password=/g) || []).length); t += 5_000; } };
  const p1 = await drain(T0 + 125_000);
  assert.equal(f.queries.length, 2, 'una consulta de vigentes y otra de vencidas/anuladas');
  assert.equal(f.queries[0].where.fieldFilter.op, 'IN');
  assert.deepEqual(p1, [CHUNK, CHUNK, CHUNK, 250 - 3 * CHUNK], 'tandas de 80 hasta completar las 250');
  assert.equal(await rr.nextChunk(T0 + 125_000 + SECOND_PASS_MS - 10_000), '', 'espera la segunda pasada');
  assert.notEqual(f.store.doc.resync_pending, false);
  const p2 = await drain(T0 + 120_000 + SECOND_PASS_MS + 1_000);
  assert.deepEqual(p2, p1, 'segunda pasada completa a los 10 min');
  assert.equal(f.queries.length, 4, 'la segunda pasada vuelve a leer las fichas');
  assert.equal(await rr.nextChunk(T0 + 3 * SECOND_PASS_MS), '', 'después no entrega nada más');
  assert.equal(f.store.doc.resync_pending, false, 'deja constancia de que terminó');
  ok('detecta el reinicio, entrega en tandas de 80 y repite la pasada a los 10 minutos');
}
{
  // Reinicio del servidor (Render): recuerda la hora de arranque guardada.
  const boot = new Date(T0 - 4 * 3600_000).toISOString();
  const f = fakeDeps({ bootDoc: { boot_at: boot } });
  const rr = createRebootResync(f.deps);
  assert.equal(await rr.observe('04:10:00', T0 + 600_000), false, 'mismo arranque: no recarga');
  const f2 = fakeDeps({ bootDoc: { boot_at: boot } });
  const rr2 = createRebootResync(f2.deps);
  assert.equal(await rr2.observe('00:03:00', T0), true, 'el router se reinició mientras el servidor estaba caído');
  ok('tras reiniciarse el servidor compara con la hora de arranque guardada');
}
{
  // Fallo al consultar: reintenta en 1 minuto.
  const f = fakeDeps({ bootDoc: { boot_at: new Date(T0 - 3600_000).toISOString() } });
  let fail = true;
  const q0 = f.deps.runQuery;
  f.deps.runQuery = async (q) => { if (fail) throw new Error('cuota'); return q0(q); };
  const rr = createRebootResync(f.deps);
  assert.equal(await rr.observe('00:01:00', T0), true);
  assert.equal(await rr.nextChunk(T0 + 1_000), '');
  fail = false;
  assert.equal(await rr.nextChunk(T0 + 30_000), '', 'espera el reintento');
  assert.ok((await rr.nextChunk(T0 + 62_000)).includes('password='));
  ok('si Firestore falla, reintenta al minuto sin perder la recarga');
}

{
  // 6. Tras un reinicio también vuelve a crear los dispositivos autorizados de la última lista.
  const f = fakeDeps({ bootDoc: { boot_at: new Date(T0 - 3600_000).toISOString() } });
  let lecturas = 0;
  const lista = [
    { mac: '70:85:6c:ef:7b:32', address: '', type: 'bypassed', disabled: false, comment: 'AP RIO' },
    { mac: '70:85:6C:EF:7B:32', address: '192.168.20.3', type: 'bypassed', disabled: false, comment: 'AP "Zona" [Rio]' },
    { mac: '70:85:6C:EF:7B:32', address: '', type: 'bypassed', disabled: false, comment: 'repetido' },
    { mac: 'AA:BB:CC:DD:EE:01', address: '192.168.20.9', type: 'blocked', disabled: true, comment: 'desactivado' },
    { mac: '', address: '192.168.20.250', type: 'bypassed', disabled: false, comment: 'sin MAC' },
    { mac: 'AA:BB:CC:DD:EE:02', address: '10.0.0.0/24', type: 'bypassed', disabled: false, comment: 'rango' },
  ];
  f.deps.getRouterBindings = async () => { lecturas++; return lista.slice(); };
  const rr = createRebootResync(f.deps);
  assert.equal(await rr.observe('04:00:00', T0 - 1_000), false, 'mismo arranque');
  assert.equal(lecturas, 0, 'sin reinicio no lee la lista');
  assert.equal(await rr.observe('00:00:30', T0 + 60_000), true);
  assert.equal(lecturas, 1, 'la lista se guarda al detectar el reinicio');
  lista.length = 0; // después el router reporta su configuración vieja: no afecta a la recarga
  const c1 = await rr.nextChunk(T0 + 61_000);
  const bl = c1.split('\n').filter((l) => l.includes('/ip hotspot ip-binding'));
  assert.equal(bl.length, 2, 'una línea por pareja MAC + IP válida; sin desactivados, sin MAC ni rangos');
  assert.match(bl[0], /mac-address="70:85:6C:EF:7B:32" and !address/);
  assert.match(bl[1], /mac-address="70:85:6C:EF:7B:32" and address="192\.168\.20\.3"/);
  assert.match(bl[1], /comment="AP Zona Rio"/, 'nombre saneado');
  for (const l of bl) assert.doesNotMatch(l, /remove|royAck/, 'no borra ni confirma');
  assert.ok(c1.indexOf('ip-binding') < c1.indexOf('password='), 'los dispositivos van antes que las fichas');
  ok('tras un reinicio también vuelve a crear los dispositivos de la última lista, sin borrar ni confirmar');
}
{
  // 7. Si no puede leer la lista de dispositivos, recarga las fichas igual.
  const f = fakeDeps({ bootDoc: { boot_at: new Date(T0 - 3600_000).toISOString() } });
  f.deps.getRouterBindings = async () => { throw new Error('cuota'); };
  const rr = createRebootResync(f.deps);
  assert.equal(await rr.observe('00:01:00', T0), true);
  const c = await rr.nextChunk(T0 + 1_000);
  assert.ok(c.includes('password='));
  assert.doesNotMatch(c, /ip-binding/);
  ok('si no puede leer la lista de dispositivos, recarga las fichas igual');
}

{
  // Dos apagones con menos de 2 minutos entre un arranque y el otro.
  const f = fakeDeps(); let lista = [1, 2, 3].map((i) => ({ mac: `AA:BB:CC:DD:EE:0${i}`, address: '', type: 'bypassed', disabled: false, comment: `E${i}` }));
  f.deps.getRouterBindings = async () => lista.slice();
  const rr = createRebootResync(f.deps);
  assert.equal(await rr.observe('04:00:00', T0), false);
  assert.equal(await rr.observe('00:00:40', T0 + 120_000), true, 'primer arranque');
  assert.equal(await rr.observe('00:01:10', T0 + 150_000), false);
  assert.equal(await rr.observe('00:00:50', T0 + 152_000), false, 'un SYNC que llega tarde no es otro arranque');
  assert.equal(await rr.observe('00:01:15', T0 + 155_000), false);
  lista = lista.slice(0, 1); // el router alcanzó a reportar la lista de su configuración vieja
  assert.equal(await rr.observe('00:00:35', T0 + 195_000), true, 'segundo arranque, 80 segundos después');
  assert.equal(rr._state.bindings.length, 3, 'conserva la lista completa del primer apagón');
  assert.equal(await rr.observe('00:00:40', T0 + 200_000), false);
  ok('dos apagones seguidos cuentan como dos arranques');
}

console.log(`\n${n} grupos de pruebas OK`);
})().catch((e) => { console.error(e); process.exit(1); });
