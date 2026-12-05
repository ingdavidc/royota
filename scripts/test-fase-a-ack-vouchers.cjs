'use strict';
/**
 * ACK de fichas (ruta de respaldo SQLite) con SQLite intacto. Solo Firebase Emulator:
 *   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-fase-a-ack-vouchers.cjs"
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido');
// Aislamiento: dotenv no sobrescribe variables ya definidas (aunque estén vacías).
for (const k of ['FIREBASE_SERVICE_ACCOUNT', 'GEMINI_API_KEY', 'WHATSAPP_TOKEN', 'WOMPI_PRIVATE_KEY', 'MIKROTIK_PASS']) process.env[k] = '';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'royota-ack-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  FIREBASE_PROJECT_ID: 'demo-royota-lab',
  DB_PATH: path.join(tmp, 'fichas.db'),
  ADMIN_USER: 'admin',
  ADMIN_PASS: 'AckTest!2026',
  JWT_SECRET: 'acktest-jwt-secret-min-32-characters-long',
  MIKROTIK_SYNC_TOKEN: 'acktest-sync-token-32-chars-minimum',
  MIKROTIK_CLOUD_SYNC_ONLY: 'true',
  ENABLE_ROUTER_INFRA_CHANGES: 'false',
  ENABLE_LIVE_WOMPI_PAYMENTS: 'false',
  ALLOW_DESTRUCTIVE_RESET: 'false',
});

const express = require('express');

(async () => {
  let failVoucherWrite = false;
  const origFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    assert.ok(u.startsWith('http://127.0.0.1') || u.startsWith('http://localhost'), 'petición fuera del laboratorio');
    if (failVoucherWrite && opts.method === 'PATCH' && u.includes('/documents/vouchers/')) {
      return new Response('{"error":{"code":503}}', { status: 503 });
    }
    return origFetch(url, opts);
  };

  const db = require('../src/database').getDb();
  const store = require('../src/services/firestore-store');
  const app = express();
  app.use('/api/mikrotik', require('../src/routes/mikrotik'));
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}/api/mikrotik/sync`;
  const token = `token=${process.env.MIKROTIK_SYNC_TOKEN}`;

  const planId = db.prepare("INSERT INTO plans (name, duration, speed_limit, price, profile_name) VALUES ('Plan ACK', '1h', '2M/2M', 2000, 'perfil-1h')").run().lastInsertRowid;
  const codes = ['ACKTEST01', 'ACKGONE02'];
  const ids = codes.map((code) => db.prepare("INSERT INTO vouchers (code, plan_id, status) VALUES (?, ?, 'available')").run(code, planId).lastInsertRowid);
  // Solo la primera existe en Firestore; la segunda simula una ficha borrada desde el panel.
  await store.setDoc(`/vouchers/${codes[0]}`, { code: codes[0], status: 'available', mikrotik_synced: false });

  const rsc = await (await fetch(`${base}/vouchers.rsc?${token}`)).text();
  const batch = rsc.match(/batch=([a-f0-9]{16})/)?.[1];
  assert.ok(batch && codes.every((c) => rsc.includes(c)), 'el lote debe incluir ambas fichas');
  const ackUrl = `${base}/ack?${token}&batch=${batch}&v=${ids.join(',')},`;
  const synced = () => db.prepare('SELECT SUM(mikrotik_synced) AS s FROM vouchers WHERE id IN (?, ?)').get(...ids).s;

  failVoucherWrite = true;
  assert.equal((await fetch(ackUrl)).status, 500);
  assert.equal(synced(), 0, 'si Firestore falla, SQLite sigue pendiente');

  failVoucherWrite = false;
  assert.equal((await fetch(ackUrl)).status, 200);
  assert.equal(synced(), 2);
  const doc = await store.getDoc(`/vouchers/${codes[0]}`);
  assert.equal(doc.mikrotik_synced, true, 'Firestore confirmado');
  assert.equal(doc.status, 'available', 'merge conserva los demás campos');
  assert.equal(await store.getDoc(`/vouchers/${codes[1]}`), null, 'una ficha borrada no se recrea');

  console.log('OK ACK de fichas: fallo conserva pendiente, reintento confirma, sin documentos fantasma');
  srv.close();
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
