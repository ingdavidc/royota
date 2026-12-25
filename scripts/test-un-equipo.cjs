'use strict';
// Una ficha, un equipo: qué se le envía al router, cada cuánto viaja y qué se guarda de su informe (Emulator).
//   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-un-equipo.cjs"
const assert = require('node:assert/strict');
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido');
for (const k of ['FIREBASE_SERVICE_ACCOUNT', 'GEMINI_API_KEY', 'WHATSAPP_TOKEN', 'MIKROTIK_PASS']) process.env[k] = ' ';
delete process.env.ENABLE_SHARE_GUARD;
const TOK = 'token-router-sync-32-chars-minimum-A';
Object.assign(process.env, {
  NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'demo-royota-lab', DB_PATH: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'royota-ue-')), 'f.db'),
  ADMIN_PASS: 'LabAdminPass!2026', JWT_SECRET: 'ue-jwt-secret-min-32-characters-long!!', MIKROTIK_SYNC_TOKEN: TOK, MIKROTIK_CLOUD_SYNC_ONLY: 'true',
});
const real = Date.now; let extra = 0; Date.now = () => real() + extra;
const { buildShareGuard, parseShareGuard, notBrowsing, COMMENT } = require('../src/services/mikrotik-share-guard');
const ok = (m) => console.log('OK', m);
const BASE = 'https://royota-bot.onrender.com';
const REGLA = /\/ip firewall mangle add chain=forward out-interface=bridge-hotspot hotspot=to-client,auth dst-address=!192\.168\.20\.2-192\.168\.20\.20 dst-address-list=!royota-checkout action=change-ttl new-ttl=set:1 passthrough=yes comment="ROYOTA sin compartir v1"/g;
const RETIRA = /\/ip firewall mangle remove \[find where comment="ROYOTA sin compartir v1"\]/;

function modulo() {
  const on = buildShareGuard({ apiBase: BASE, token: TOK }), off = buildShareGuard({ apiBase: BASE, token: TOK, enabled: false });
  assert.equal(on.match(REGLA).length, 1);
  assert.ok(on.indexOf(`:if ([:len [/ip firewall mangle find where comment="${COMMENT}"]] = 0)`) < on.search(REGLA), 'solo la crea si falta');
  assert.match(on, /free-hdd-space\] < 153600\) do=\{ :error/);
  assert.match(on, /shared-users\]\] != "1"\) do=\{ [^\n]*set \$p shared-users=1 \}/);
  assert.match(off, RETIRA); assert.doesNotMatch(off, / add |shared-users/);
  for (const s of [on, off]) {
    assert.equal(s.split('{').length, s.split('}').length, 'llaves completas');
    assert.doesNotMatch(s, /firewall (filter|nat|raw)|dhcp|ip-binding|hotspot user (add|remove|set)|\/system (reboot|script|scheduler|package)|\/file|\/interface \w+ (set|add|remove)/, 'no toca nada más');
    assert.match(s, /X-Sync-Token:/); assert.doesNotMatch(s, /[?&]token=/); assert.match(s, /check-certificate=yes/);
  }
  const perfiles = new RegExp(/profile find where name~"([^"]+)"/.exec(on)[1]);
  for (const p of ['1 Hora Basico', '1 Hora Premium', '5 Horas Basico', '5 Horas Premium', '1 Dia Basico', '1 Dia Premium']) assert.match(p, perfiles);
  for (const p of ['default', 'royota-pay', 'perfil-trial-2m', 'royota-checkout']) assert.doesNotMatch(p, perfiles);
  for (const x of [{ apiBase: 'https://x.co/a"b', token: TOK }, { apiBase: BASE, token: 'corto' }, { apiBase: BASE, token: TOK, equipment: '192.168.20.2 action=drop' }]) assert.throws(() => buildShareGuard(x));
  const bien = { n: '1', k: '6', b: '2', m: '0', a: '9', x: '1' };
  assert.deepEqual(parseShareGuard(bien), { share_rule: 1, voucher_profiles: 6, bound_profiles: 2, fixed_profiles: 0, long_sessions: 9, silent_sessions: 1 });
  for (const q of [{}, { n: '1', k: '6', b: '2', m: '0' }, { ...bien, n: '-1' }, { ...bien, n: '1;' }, { ...bien, n: ['1', '2'] }, { ...bien, x: '1000' }]) assert.throws(() => parseShareGuard(q));
  for (const [n, a, x, si] of [[1, 3, 3, true], [1, 5, 3, true], [1, 10, 3, false], [1, 2, 2, false], [0, 5, 5, false], [1, 0, 0, false], [1, 80, 39, false], [1, 80, 40, true]]) {
    assert.equal(notBrowsing({ share_rule: n, long_sessions: a, silent_sessions: x }), si, `regla ${n}, conectados ${a}, sin navegar ${x}`);
  }
  ok('1. La orden crea una sola regla, solo para clientes con ficha (ni pago, ni equipos .2 a .20), y deja un equipo por ficha en los perfiles de fichas');
}

(async () => {
  modulo();
  const express = require('express'); const { getDoc } = require('../src/services/firestore-store');
  const app = express(); app.use(express.json()); app.use('/api/mikrotik', require('../src/routes/mikrotik'));
  const srv = http.createServer(app); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}/api/mikrotik/sync`, H = { headers: { 'X-Sync-Token': TOK } };
  let up = 6 * 3600; const reloj = (s) => [s / 3600, (s % 3600) / 60, s % 60].map((x) => String(Math.floor(x)).padStart(2, '0')).join(':');
  const sync = async (s = 5) => { extra += s * 1000; up += s; return (await fetch(`${base}/vouchers.rsc?u=${reloj(up)}`, H)).text(); };
  const informa = async (q, h = H) => (await fetch(`${base}/share-guard?${q}`, h)).status;
  const veces = (t) => (t.match(REGLA) || []).length;
  try {
    assert.equal(veces(await sync()), 0, 'primero la revisión del disco');
    await fetch(`${base}/disk-step?n=78&r=0&f=204800&h=0&p=10`, H);
    let hallada = ''; for (let i = 0; i < 6 && !hallada; i++) { const t = await sync(); if (veces(t)) hallada = t; }
    assert.equal(veces(hallada), 1); assert.match(hallada, /ROYOTA exento/, 'viaja con las reglas de los equipos'); assert.ok(Buffer.byteLength(hallada) < 64 * 1024, `respuesta de ${Buffer.byteLength(hallada)} bytes`);
    let n = 0; for (let i = 0; i < 24; i++) n += veces(await sync(20)); assert.equal(n, 0, 'no se repite en cada SYNC');
    n = 0; for (let i = 0; i < 9; i++) n += veces(await sync(20)); assert.equal(n, 1, 'cada 10 minutos');
    ok(`2. Viaja una vez cada 10 minutos, con las reglas de los equipos (${Buffer.byteLength(hallada)} bytes en total)`);

    const Q = 'n=1&k=6&b=2&m=0&a=9&x=1', D = '/telemetry/mikrotik_share';
    assert.ok([401, 403].includes(await informa(Q, {}))); assert.ok([401, 403].includes(await informa(Q, { headers: { 'X-Sync-Token': 'otro-token-de-32-caracteres-o-mas!!' } })));
    assert.equal(await informa('n=1&k=6&b=2&m=x&a=9&x=1'), 400); assert.equal(await getDoc(D), null, 'nada guardado sin token o con datos inválidos');
    assert.equal(await informa(Q), 200); const a = await getDoc(D); assert.deepEqual([a.share_rule, a.voucher_profiles, a.bound_profiles, a.fixed_profiles, a.long_sessions, a.silent_sessions, a.auto_off], [1, 6, 2, 0, 9, 1, undefined]);
    extra += 600_000; await informa(Q); assert.equal((await getDoc(D)).reported_at, a.reported_at, 'igual: no se vuelve a escribir');
    extra += 1000; await informa('n=0&k=6&b=2&m=0&a=9&x=1'); assert.equal((await getDoc(D)).share_rule, 0, 'si cambia, se guarda enseguida');
    extra += 3600_000; await informa('n=0&k=6&b=2&m=0&a=9&x=1'); assert.ok((await getDoc(D)).reported_at > a.reported_at);
    ok('3. El informe exige el token del router, rechaza datos inválidos y solo se guarda si cambia o una vez por hora');

    process.env.ENABLE_SHARE_GUARD = 'false';
    let quita = ''; for (let i = 0; i < 40 && !quita; i++) { const t = await sync(20); assert.equal(veces(t), 0); if (RETIRA.test(t)) quita = t; }
    assert.ok(quita); ok('4. Con ENABLE_SHARE_GUARD=false el siguiente ciclo retira la regla del router y no la vuelve a crear');

    delete process.env.ENABLE_SHARE_GUARD; const ciclo = async () => { for (let i = 0; i < 40; i++) { const t = await sync(20); if (veces(t) || RETIRA.test(t)) return t; } return ''; };
    assert.equal(veces(await ciclo()), 1, 'vuelve al quitar la variable');
    await informa('n=1&k=6&b=2&m=0&a=9&x=4'); let t = await sync(); assert.equal(veces(t) + (RETIRA.test(t) ? 1 : 0), 0, 'pocos sin navegar: no pasa nada');
    await informa('n=1&k=6&b=2&m=0&a=5&x=5'); t = await sync(); assert.match(t, RETIRA); assert.equal(veces(t), 0); assert.equal((await getDoc(D)).auto_off, true);
    assert.doesNotMatch(await sync(), RETIRA, 'una sola vez'); t = await ciclo(); assert.match(t, RETIRA); assert.equal(veces(t), 0, 'no la repone');
    ok('5. Si los clientes con ficha no navegan, la regla se retira sola en el siguiente SYNC y no vuelve');

    // El servidor se reinicia (Render lo hace a menudo): recuerda que está apagada.
    delete require.cache[require.resolve('../src/routes/mikrotik')]; const app2 = express(); app2.use(express.json()); app2.use('/api/mikrotik', require('../src/routes/mikrotik')); srv.removeAllListeners('request'); srv.on('request', app2);
    await sync(); await fetch(`${base}/disk-step?n=78&r=0&f=204800&h=0&p=10`, H); t = await ciclo(); assert.match(t, RETIRA); assert.equal(veces(t), 0); await informa('n=0&k=0&b=0&m=0&a=5&x=0'); assert.equal((await getDoc(D)).auto_off, true);
    ok('6. Tras un reinicio del servidor sigue apagada');
  } finally { srv.close(); }
  console.log('PRUEBA COMPLETA: una ficha, un equipo'); process.exit(0);
})().catch((e) => { console.error('FALLO', e); process.exit(1); });
