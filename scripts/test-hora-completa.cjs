'use strict';
// Fichas de 1 hora completas: qué se le envía al router, cada cuánto viaja y qué se guarda de su informe (Emulator).
//   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-hora-completa.cjs"
const assert = require('node:assert/strict');
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido');
for (const k of ['FIREBASE_SERVICE_ACCOUNT', 'GEMINI_API_KEY', 'WHATSAPP_TOKEN', 'MIKROTIK_PASS']) process.env[k] = ' ';
delete process.env.ENABLE_HOUR_GUARD;
const TOK = 'token-router-sync-32-chars-minimum-A';
Object.assign(process.env, {
  NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'demo-royota-lab', DB_PATH: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'royota-hc-')), 'f.db'),
  ADMIN_PASS: 'LabAdminPass!2026', JWT_SECRET: 'hc-jwt-secret-min-32-characters-long!!', MIKROTIK_SYNC_TOKEN: TOK, MIKROTIK_CLOUD_SYNC_ONLY: 'true',
});
const real = Date.now; let extra = 0; Date.now = () => real() + extra;
const { buildHourGuard, parseHourGuard } = require('../src/services/mikrotik-hour-guard');
const ok = (m) => console.log('OK', m);
const BASE = 'https://royota-bot.onrender.com', TITULO = '# ROYOTA fichas de 1 hora completas';

function modulo() {
  const s = buildHourGuard({ apiBase: BASE, token: TOK });
  assert.equal(s.split('{').length, s.split('}').length, 'llaves completas'); assert.equal(s.split('"').length % 2, 1, 'comillas completas');
  const perfiles = new RegExp(/profile find where name~"([^"]+)"/.exec(s)[1].replace('\\$', '$'));
  assert.doesNotMatch(s, /[^\\]\$"/, 'un $ sin escapar antes de la comilla rompe todo el script en RouterOS');
  for (const p of ['1 Hora Basico', '1 Hora Premium']) assert.match(p, perfiles);
  for (const p of ['5 Horas Basico', '5 Horas Premium', '1 Dia Basico', '1 Dia Premium', 'default', 'royota-pay', 'royota-checkout', '11 Hora Basico']) assert.doesNotMatch(p, perfiles);
  const escribe = s.match(/\/(?:ip|system)[a-z ]* (?:set|add|remove) [^;}]*/g).filter((x) => !/^\/ip hotspot user remove"/.test(x));
  assert.deepEqual(escribe.map((x) => x.trim()), ['/ip hotspot user profile set $p on-login=""', '/system scheduler remove $s'], 'solo vacía el on-login y quita programadores');
  assert.ok(s.indexOf('start-time=startup') < s.indexOf('set $p on-login=""'), 'solo si tiene el script viejo');
  assert.doesNotMatch(s, /reboot|\/file|firewall|ip-binding|hotspot active|\/interface|[?&]token=/); assert.match(s, /check-certificate=yes/); assert.match(s, /X-Sync-Token:/);
  for (const x of [{ apiBase: 'https://x.co/a"b', token: TOK }, { apiBase: BASE, token: 'corto' }]) assert.throws(() => buildHourGuard(x));
  assert.deepEqual(parseHourGuard({ h: '2', f: '1', b: '0', s: '3', l: '0' }), { hour_profiles: 2, fixed_now: 1, still_faulty: 0, timers_removed: 3, timers_left: 0 });
  for (const q of [{}, { h: '2', f: '0', b: '0', s: '0' }, { h: '2', f: '-1', b: '0', s: '0', l: '0' }, { h: ['2'], f: '0', b: '0', s: '0', l: '0' }, { h: '2;', f: '0', b: '0', s: '0', l: '0' }]) assert.throws(() => parseHourGuard(q));
  ok('1. Solo vacía el script viejo de los dos perfiles de 1 hora y quita los programadores que dejó');
}

(async () => {
  modulo();
  const express = require('express'); const { getDoc } = require('../src/services/firestore-store');
  const app = express(); app.use(express.json()); app.use('/api/mikrotik', require('../src/routes/mikrotik'));
  const srv = http.createServer(app); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}/api/mikrotik/sync`, H = { headers: { 'X-Sync-Token': TOK } };
  let up = 6 * 3600; const reloj = (s) => [s / 3600, (s % 3600) / 60, s % 60].map((x) => String(Math.floor(x)).padStart(2, '0')).join(':');
  const sync = async (s = 5) => { extra += s * 1000; up += s; return (await fetch(`${base}/vouchers.rsc?u=${reloj(up)}`, H)).text(); };
  const veces = (t) => t.split(TITULO).length - 1, informa = async (q, h = H) => (await fetch(`${base}/hour-guard?${q}`, h)).status;
  try {
    assert.equal(veces(await sync()), 0, 'primero la revisión del disco');
    await fetch(`${base}/disk-step?n=78&r=0&f=204800&h=0&p=10`, H);
    let hallada = ''; for (let i = 0; i < 6 && !hallada; i++) { const t = await sync(); if (veces(t)) hallada = t; }
    assert.equal(veces(hallada), 1); assert.match(hallada, /ROYOTA una ficha, un equipo/, 'el bloqueo de compartir sigue viajando'); assert.ok(Buffer.byteLength(hallada) < 64 * 1024, `respuesta de ${Buffer.byteLength(hallada)} bytes`);
    let n = 0; for (let i = 0; i < 24; i++) n += veces(await sync(20)); assert.equal(n, 0); for (let i = 0; i < 9; i++) n += veces(await sync(20)); assert.equal(n, 1, 'cada 10 minutos');
    ok(`2. Viaja una vez cada 10 minutos (${Buffer.byteLength(hallada)} bytes en total)`);

    const D = '/telemetry/mikrotik_hour', LISTO = 'h=2&f=0&b=0&s=0&l=0';
    assert.ok([401, 403].includes(await informa(LISTO, {}))); assert.equal(await informa('h=2&f=x&b=0&s=0&l=0'), 400); assert.equal(await getDoc(D), null);
    assert.equal(await informa('h=2&f=2&b=0&s=3&l=0'), 200); const a = await getDoc(D); assert.deepEqual([a.still_faulty, a.last_fix_profiles, a.last_fix_timers], [0, 2, 3]);
    extra += 600_000; await informa(LISTO); const b = await getDoc(D); assert.deepEqual([b.fixed_now, b.last_fix_profiles, b.last_fix_at], [0, 2, a.last_fix_at], 'queda la fecha de la corrección');
    extra += 3600_000; await informa(LISTO); assert.equal((await getDoc(D)).reported_at, b.reported_at, 'igual: no se vuelve a escribir');
    extra += 6 * 3600_000; await informa(LISTO); assert.ok((await getDoc(D)).reported_at > b.reported_at);
    ok('3. El informe exige el token del router, rechaza datos inválidos y casi no gasta cuota');

    process.env.ENABLE_HOUR_GUARD = 'false'; n = 0; let otras = 0; for (let i = 0; i < 40; i++) { const t = await sync(20); n += veces(t); otras += /ROYOTA una ficha, un equipo/.test(t) ? 1 : 0; } assert.equal(n, 0); assert.ok(otras > 0);
    ok('4. ENABLE_HOUR_GUARD=false deja de enviarlo sin afectar lo demás');
  } finally { srv.close(); }
  console.log('PRUEBA COMPLETA: fichas de 1 hora completas'); process.exit(0);
})().catch((e) => { console.error('FALLO', e); process.exit(1); });
