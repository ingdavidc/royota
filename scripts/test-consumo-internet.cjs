'use strict';
// Consumo de internet: qué se le pregunta al router, cómo se suma y qué ve el panel (Emulator).
//   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-consumo-internet.cjs"
const assert = require('node:assert/strict');
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido');
for (const k of ['FIREBASE_SERVICE_ACCOUNT', 'GEMINI_API_KEY', 'WHATSAPP_TOKEN', 'MIKROTIK_PASS']) process.env[k] = ' ';
delete process.env.ENABLE_INTERNET_USAGE; delete process.env.INTERNET_DOWN_MBPS;
const TOK = 'token-router-sync-32-chars-minimum-A';
Object.assign(process.env, {
  NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'demo-royota-lab', DB_PATH: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'royota-ci-')), 'f.db'),
  ADMIN_PASS: 'LabAdminPass!2026', JWT_SECRET: 'ci-jwt-secret-min-32-characters-long!!', MIKROTIK_SYNC_TOKEN: TOK, MIKROTIK_CLOUD_SYNC_ONLY: 'true',
});
const real = Date.now; let extra = 0; Date.now = () => real() + extra;
const { buildInternetReport, parseInternetReport, createInternetUsage } = require('../src/services/internet-usage');
const { parseUptimeSec } = require('../src/services/mikrotik-reboot-resync');
const vista = require('../docs/js/internet-usage.js');
const ok = (m) => console.log('OK', m);
const BASE = 'https://royota-bot.onrender.com', TITULO = '# ROYOTA consumo de internet';
const MB = (megas, seg) => Math.round(megas * 1e6 / 8 * seg);

function modulo() {
  const s = buildInternetReport({ apiBase: BASE, token: TOK });
  assert.equal(s.split('{').length, s.split('}').length); assert.equal(s.split('(').length, s.split(')').length); assert.equal(s.split('[').length, s.split(']').length); assert.equal(s.split('"').length % 2, 1);
  assert.doesNotMatch(s, /\b(?:add|remove|enable|disable|reboot|reset|import|run|print|monitor)\b|\/file|[?&]token=/, 'solo lectura');
  assert.deepEqual(s.match(/\/[a-z][a-z ]* set /g), null, 'no cambia ninguna configuración');
  assert.match(s, /check-certificate=yes output=none/); assert.match(s, /X-Sync-Token:/); assert.ok(Buffer.byteLength(s) < 1500);
  for (const x of [{ apiBase: 'https://x.co/a"b', token: TOK }, { apiBase: BASE, token: 'corto' }]) assert.throws(() => buildInternetReport(x));
  assert.deepEqual(parseInternetReport({ r: '123456789012', t: '5', u: '1w2d03:04:05', c: '41', s: '1' }, parseUptimeSec), { rx: 123456789012, tx: 5, up: 788645, users: 41, route: true });
  for (const q of [{}, { r: '-1', t: '5', u: '00:01:00', c: '1', s: '1' }, { r: '1', t: '5', u: 'x', c: '1', s: '1' }, { r: '1', t: '5', u: '00:01:00', c: '1', s: '2' }, { r: ['1'], t: '5', u: '00:01:00', c: '1', s: '1' }, { r: '1', t: '5', u: '', c: '1', s: '1' }]) assert.throws(() => parseInternetReport(q, parseUptimeSec));
  ok('1. Solo lee contadores del router y rechaza informes inválidos');
}

async function cuentas() {
  const base = {}; let falla = false, lecturas = 0, escrituras = 0;
  const nuevo = () => createInternetUsage({ load: async (p) => { lecturas++; if (falla) throw new Error('sin base'); return base[p] ? JSON.parse(JSON.stringify(base[p])) : null; }, save: async (p, d) => { if (falla) throw new Error('sin base'); escrituras++; base[p] = d; } });
  let t = Date.parse('2026-12-31T19:00:00Z'), r = { rx: 5e9, tx: 1e9, up: 90000, users: 0, route: true }, u = nuevo(); // 2 p. m. en Colombia
  const minuto = async (megas, { sube = 1, users = 10, seg = 60 } = {}) => { t += seg * 1000; r = { ...r, rx: r.rx + MB(megas, seg), tx: r.tx + MB(sube, seg), up: r.up + seg, users }; await u.observe(r, t); };
  await u.observe(r, t);
  assert.deepEqual((await u.month('', t)).days, [], 'lo anterior al primer dato no se atribuye a hoy');
  for (let i = 0; i < 10; i++) await minuto(40); await minuto(95, { users: 33, sube: 7 }); for (let i = 0; i < 9; i++) await minuto(85);
  let m = await u.month('', t), d = m.days[0];
  assert.deepEqual([m.month, m.today, m.plan_mbps, d.day, d.peak_down, d.peak_up, d.peak_hour, d.max_users, d.measured_min, d.full_min], ['2026-12', '2026-12-31', 100, '2026-12-31', 95, 7, 14, 33, 20, 10]);
  assert.equal(d.down_bytes, MB(40, 600) + MB(95, 60) + MB(85, 540)); assert.equal(m.advice.level, 'midiendo');
  ok('2. Suma los datos, y calcula el pico, su hora y el tiempo casi lleno');

  await minuto(500, { seg: 0 }); // repetido
  const antes = (await u.month('', t)).days[0]; t += 3600_000; r = { ...r, rx: r.rx + MB(20, 3600), up: r.up + 3600 }; await u.observe(r, t);
  d = (await u.month('', t)).days[0]; assert.equal(d.down_bytes - antes.down_bytes, MB(20, 3600)); assert.deepEqual([d.peak_down, d.measured_min], [95, 20], 'una hora sin datos suma, pero no inventa velocidad');
  t += 300_000; r = { ...r, rx: MB(30, 60), tx: 100, up: 60 }; await u.observe(r, t);
  const luz = (await u.month('', t)).days[0]; assert.equal(luz.down_bytes - d.down_bytes, MB(30, 60), 'tras un apagón el contador empieza de cero');
  r = { ...r, rx: r.rx + 9e13, up: r.up + 60 }; t += 60_000; await u.observe(r, t); assert.equal((await u.month('', t)).days[0].down_bytes, luz.down_bytes, 'un salto imposible no cuenta');
  ok('3. Cortes de internet, apagones y datos imposibles no dañan la cuenta');

  await u.flush(t); const guardado = (await u.month('', t)).days[0].down_bytes; u = nuevo(); // publicación: servidor nuevo
  await minuto(10); assert.ok((await u.month('', t)).days[0].down_bytes >= guardado, 'el panel ve lo guardado aunque el servidor acabe de arrancar');
  for (let i = 0; i < 3; i++) await minuto(10); assert.equal((await u.month('', t)).days[0].down_bytes, guardado + MB(10, 240), 'retoma sin perder ni repetir');
  falla = true; for (let i = 0; i < 30; i++) await minuto(10); falla = false; const enMemoria = (await u.month('', t)).days[0].down_bytes; for (let i = 0; i < 20; i++) await minuto(10);
  assert.equal(enMemoria, guardado + MB(10, 34 * 60)); assert.equal(Object.values(JSON.parse(base['/telemetry/internet_2026-12'].days_json)['2026-12-31']).length > 0, true);
  const w = nuevo(); falla = true; u = w; for (let i = 0; i < 9; i++) await minuto(10); falla = false; assert.equal(escrituras > 0, true); for (let i = 0; i < 6; i++) await minuto(10);
  assert.ok((await w.month('', t)).days[0].down_bytes > enMemoria, 'si la base falla al arrancar no pisa lo que ya había');
  ok('4. Sobrevive a publicaciones y a la base sin cupo');

  lecturas = escrituras = 0; while (t < Date.parse('2027-01-02T04:59:00Z')) await minuto(90);
  assert.ok(lecturas <= 1 && escrituras <= 150, `gasto en 32 horas: ${lecturas} lecturas y ${escrituras} escrituras`);
  m = await u.month('', t); assert.deepEqual([m.month, m.days.length, m.days[0].day, m.days[0].measured_min, m.days[0].full_min], ['2027-01', 1, '2027-01-01', 1440, 1440]);
  assert.equal(m.advice.days, 2, 'el consejo mira también los días del mes anterior'); assert.equal((await u.month('2026-12', t)).days.length, 1); assert.equal((await u.month('2099-01', t)).month, '2027-01');
  while (t < Date.parse('2027-01-04T12:00:00Z')) await minuto(90); m = await u.month('', t); assert.equal(m.advice.level, 'ampliar');
  assert.ok(Buffer.byteLength(base['/telemetry/internet_2027-01'].days_json) / 4 * 31 < 200_000, 'el mes cabe de sobra en un documento');
  ok(`5. Cambio de día y de mes en hora de Colombia, con poco gasto`);
  assert.deepEqual([vista.datos(1234e9), vista.datos(87.4e9), vista.datos(3.26e9), vista.datos(5e6), vista.hora(0), vista.hora(14), vista.hora(null), vista.tiempo(95), vista.tiempo(0)], ['1,23 TB', '87 GB', '3,3 GB', '5 MB', '12 a. m.', '2 p. m.', '—', '1 h 35 min', '0 min']);
  assert.match(vista.consejo({ level: 'ampliar', days: 7, full_days: 4 }, 100).texto, /Conviene ampliar.*4 de los últimos 7/); assert.ok(vista.escala([{ peak_down: 10 }], 100) > 100);
}

(async () => {
  modulo(); await cuentas();
  const express = require('express'); const { getDoc } = require('../src/services/firestore-store');
  const app = express(); app.use(express.json()); app.use('/api/auth', require('../src/routes/auth')); app.use('/api/mikrotik', require('../src/routes/mikrotik'));
  const srv = http.createServer(app); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const root = `http://127.0.0.1:${srv.address().port}/api/mikrotik`, H = { headers: { 'X-Sync-Token': TOK } };
  let up = 6 * 3600; const reloj = (s) => [s / 3600, (s % 3600) / 60, s % 60].map((x) => String(Math.floor(x)).padStart(2, '0')).join(':');
  const sync = async (s = 5) => { extra += s * 1000; up += s; return (await fetch(`${root}/sync/vouchers.rsc?u=${reloj(up)}`, H)).text(); };
  const informa = async (q, h = H) => (await fetch(`${root}/sync/internet?${q}`, h)).status;
  try {
    assert.ok(!(await sync()).includes(TITULO), 'primero la revisión del disco'); await fetch(`${root}/sync/disk-step?n=78&r=0&f=204800&h=0&p=10`, H);
    let n = 0, solo = true, mayor = 0; for (let i = 0; i < 120; i++) { const t = await sync(); if (t.includes(TITULO)) { n++; solo = solo && !/ROYOTA una ficha|ROYOTA fichas de 1 hora/.test(t); mayor = Math.max(mayor, Buffer.byteLength(t)); } }
    assert.ok(n >= 7 && n <= 10, `viajó ${n} veces en 10 minutos`); assert.ok(solo, 'nunca junto con otro reporte'); assert.ok(mayor < 32 * 1024);
    ok(`6. Viaja una vez por minuto y nunca junto con otro reporte (${n} en 10 minutos)`);
    assert.ok([401, 403].includes(await informa('r=1&t=1&u=01:00:00&c=1&s=1', {}))); assert.equal(await informa('r=x&t=1&u=01:00:00&c=1&s=1'), 400);
    for (let i = 0; i < 5; i++) { extra += 60_000; assert.equal(await informa(`r=${1e9 + MB(50, 60) * i}&t=${1e6 * i}&u=0${1}:0${i}:00&c=7&s=1`), 200); }
    await new Promise((r) => setTimeout(r, 1500)); const mes = new Date(Date.now() - 5 * 3600_000).toISOString().slice(0, 7), doc = await getDoc(`/telemetry/internet_${mes}`);
    assert.ok(doc && doc.route_found, 'queda guardado');
    assert.ok([401, 403].includes((await fetch(`${root}/internet-usage`)).status), 'el consumo exige sesión de administrador');
    const jwt = require('jsonwebtoken').sign({ id: 1, username: 'admin', role: 'superadmin' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const resp = await fetch(`${root}/internet-usage`, { headers: { Authorization: `Bearer ${jwt}` } }), v = await resp.json();
    assert.equal(resp.status, 200, JSON.stringify(v)); assert.equal(v.days.reduce((s, d) => s + d.down_bytes, 0), MB(50, 240)); assert.equal(v.days.at(-1).peak_down, 50);
    ok('7. El informe exige el token del router y el panel exige administrador');
    process.env.ENABLE_INTERNET_USAGE = 'false'; n = 0; for (let i = 0; i < 40; i++) n += (await sync(20)).includes(TITULO) ? 1 : 0; assert.equal(n, 0);
    ok('8. ENABLE_INTERNET_USAGE=false deja de preguntar');
  } finally { srv.close(); }
  console.log('PRUEBA COMPLETA: consumo de internet'); process.exit(0);
})().catch((e) => { console.error('FALLO', e); process.exit(1); });
