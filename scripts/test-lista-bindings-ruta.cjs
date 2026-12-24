'use strict';
// Ruta POST /api/mikrotik/sync/bindings-report contra el emulador de Firestore:
// solo con el token del router, valida el cuerpo, guarda la lista completa y limita la frecuencia.
// Uso: firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-lista-bindings-ruta.cjs"
const assert = require('node:assert/strict');
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido');
for (const k of ['FIREBASE_SERVICE_ACCOUNT', 'GEMINI_API_KEY', 'WHATSAPP_TOKEN', 'MIKROTIK_PASS']) process.env[k] = ' ';
const TOK = 'token-router-sync-32-chars-minimum-A', NEXT = 'token-reserva-sync-32-chars-minimum-B';
Object.assign(process.env, {
  NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'demo-royota-lab', DB_PATH: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'royota-lb-')), 'f.db'),
  ADMIN_PASS: 'LabAdminPass!2026', JWT_SECRET: 'lb-jwt-secret-min-32-characters-long!!', MIKROTIK_SYNC_TOKEN: TOK, MIKROTIK_SYNC_TOKEN_NEXT: NEXT, MIKROTIK_CLOUD_SYNC_ONLY: 'true',
});
const express = require('express');
const { getDoc } = require('../src/services/firestore-store');
const ok = (m) => console.log('OK', m);
(async () => {
  const app = express(); app.use(express.json()); app.use(express.text({ type: 'text/plain', limit: '256kb' }));
  app.use('/api/mikrotik', require('../src/routes/mikrotik'));
  const srv = http.createServer(app); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}/api/mikrotik/sync/bindings-report`;
  const post = async (token, body) => {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain', ...(token ? { 'X-Sync-Token': token } : {}) }, body });
    return r.status;
  };
  const cuerpo = 'v1\n70:85:6C:EF:7B:32||bypassed|false|AP Ruijie nuevo\nAA:BB:CC:00:00:02|192.168.20.248|bypassed|false|TV\n';
  try {
    assert.ok([401, 403].includes(await post('', cuerpo)));
    assert.ok([401, 403].includes(await post('otro-token-cualquiera-de-32-chars!!', cuerpo)));
    assert.equal(await getDoc('/telemetry/mikrotik_bindings'), null, 'nada guardado sin token');
    ok('1. Sin el token del router se rechaza y no guarda nada');

    assert.equal(await post(TOK, 'hola\nAA:BB:CC:00:00:02||bypassed|false|x'), 400);
    assert.equal(await getDoc('/telemetry/mikrotik_bindings'), null);
    ok('2. Un cuerpo con formato desconocido se rechaza');

    assert.equal(await post(TOK, cuerpo), 200);
    const d1 = await getDoc('/telemetry/mikrotik_bindings');
    assert.equal(d1.count, 2);
    const it1 = JSON.parse(d1.items_json);
    assert.equal(it1[0].mac, '70:85:6C:EF:7B:32');
    assert.equal(it1[1].address, '192.168.20.248');
    assert.equal(it1[0].comment, 'AP Ruijie nuevo');
    assert.ok(Date.now() - new Date(d1.reported_at).getTime() < 60_000);
    ok('3. Con el token del router guarda la lista completa con su hora');

    assert.equal(await post(NEXT, 'v1\n'), 200);
    const d2 = await getDoc('/telemetry/mikrotik_bindings');
    assert.equal(d2.count, 2, 'dentro de 10 s no reescribe');
    ok('4. El token de reserva también se acepta y la frecuencia queda limitada');

    const urlD = url.replace('/bindings-report', '/devices-report');
    const postD = async (token, body) => (await fetch(urlD, { method: 'POST', headers: { 'Content-Type': 'text/plain', ...(token ? { 'X-Sync-Token': token } : {}) }, body })).status;
    const est = 'v1\nB|70:85:6C:EF:7B:32|192.168.20.57|bridge-hotspot|192.168.20.57|bound|Ruijie|192.168.20.57|false|false\nN|70:85:6C:EF:7B:33|192.168.20.58|bridge-hotspot|RAP\n';
    assert.ok([401, 403].includes(await postD('', est)));
    assert.equal(await postD(TOK, 'hola'), 400);
    assert.equal(await getDoc('/telemetry/mikrotik_devices'), null);
    assert.equal(await postD(TOK, est), 200);
    const dd = await getDoc('/telemetry/mikrotik_devices');
    assert.equal(dd.count, 1);
    assert.equal(JSON.parse(dd.items_json)[0].arp_ip, '192.168.20.57');
    assert.equal(JSON.parse(dd.near_json)[0].mac, '70:85:6C:EF:7B:33');
    ok('5. El estado de conexión solo se acepta con el token del router y se guarda validado');

    const urlK = url.replace('/bindings-report', '/disk-report');
    const postK = async (token, body) => (await fetch(urlK, { method: 'POST', headers: { 'Content-Type': 'text/plain', ...(token ? { 'X-Sync-Token': token } : {}) }, body })).status;
    const disco = 'v1\nF|flash/viejo.backup|24825|.backup file|2026-11-01 10:00:00\nP|routeros|7.25.1|12000000|false\nX|certificados|2\n';
    assert.ok([401, 403].includes(await postK('', disco)));
    assert.equal(await postK(TOK, 'hola'), 400);
    assert.equal(await getDoc('/telemetry/mikrotik_disk'), null);
    assert.equal(await postK(TOK, disco), 200);
    const dk = await getDoc('/telemetry/mikrotik_disk');
    assert.equal(JSON.parse(dk.files_json)[0].name, 'flash/viejo.backup');
    assert.equal(JSON.parse(dk.packages_json)[0].name, 'routeros');
    assert.equal(JSON.parse(dk.info_json).certificados, '2');
    ok('6. El uso del disco solo se acepta con el token del router y se guarda validado');

    // Reinicio del router: primero la revisión del disco y el reporte; la recarga empieza en el SYNC siguiente.
    const base = url.replace('/bindings-report', '');
    const sync = async (u) => (await fetch(`${base}/vouchers.rsc?u=${u}`, { headers: { 'X-Sync-Token': TOK } })).text();
    await sync('05:00:00');
    const normal = await sync('05:00:05');
    assert.doesNotMatch(normal, /clear-history|recarga tras reinicio/, 'sin reinicio no revisa el disco');
    const r1 = await sync('00:00:40');
    assert.match(r1, /^# ROYOTA-RSC-V1\n# ROYOTA disco: espacio inicial/, 'va de primero');
    assert.match(r1, /borrar reglas repetidas[\s\S]*sync\/storage\?f=/, 'una primera tanda y, después, el reporte de memoria');
    assert.doesNotMatch(r1, /recarga tras reinicio/);
    assert.doesNotMatch(r1, /sync\/bindings-report/, 'no guarda la lista vieja de dispositivos');
    const r2 = await sync('00:00:45');
    assert.match(r2, /# ROYOTA recarga tras reinicio\n[^\n]*70:85:6C:EF:7B:32/, 'la recarga empieza con los dispositivos autorizados');
    assert.doesNotMatch(r2, /clear-history/);
    const rs = await fetch(`${base}/storage?f=0&t=16777216&fr=20600&v1=20565&hu=372`, { headers: { 'X-Sync-Token': TOK } });
    assert.equal(rs.status, 200);
    const dm = await getDoc('/telemetry/mikrotik_storage');
    assert.equal(dm.v1_rules, 20565);
    assert.match(dm.disk_cleanup, /pasada 1, faltan 36 tandas/);
    assert.ok(Date.parse(dm.disk_relief_at) > Date.now() - 60_000);
    assert.doesNotMatch(await sync('00:00:50'), /reglas repetidas/, 'espera a que el router recupere el espacio');
    ok('7. Tras un reinicio revisa el disco antes de recargar y programa la limpieza de las reglas repetidas');
  } finally { srv.close(); }
  setTimeout(() => process.exit(process.exitCode || 0), 200);
})().catch((e) => { console.error('FALLO', e && e.stack || e); process.exit(1); });
