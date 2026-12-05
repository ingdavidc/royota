'use strict';
/**
 * La reconstrucción de SQLite no debe reaprovisionar en masa fichas históricas sin `mikrotik_synced`.
 *   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-fase-a-rebuild-synced.cjs"
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido');
// Aislamiento: dotenv no sobrescribe variables ya definidas.
for (const k of ['FIREBASE_SERVICE_ACCOUNT', 'GEMINI_API_KEY', 'WHATSAPP_TOKEN', 'WOMPI_PRIVATE_KEY', 'MIKROTIK_PASS']) process.env[k] = ' ';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'royota-rebuild-'));
Object.assign(process.env, {
  NODE_ENV: 'test', FIREBASE_PROJECT_ID: 'demo-royota-lab', DB_PATH: path.join(tmp, 'fichas.db'),
  ADMIN_USER: 'admin', ADMIN_PASS: 'Rebuild!2026', JWT_SECRET: 'rebuild-jwt-secret-min-32-characters-long',
  MIKROTIK_SYNC_TOKEN: 'rebuild-sync-token-32-chars-minimum', MIKROTIK_CLOUD_SYNC_ONLY: 'true',
  ENABLE_ROUTER_INFRA_CHANGES: 'false', ENABLE_LIVE_WOMPI_PAYMENTS: 'false', ALLOW_DESTRUCTIVE_RESET: 'false',
});

const express = require('express');

(async () => {
  const db = require('../src/database').getDb();
  const store = require('../src/services/firestore-store');
  await store.setDoc('/vouchers/LEGACY001', { code: 'LEGACY001', plan_id: '1', status: 'available' });
  await store.setDoc('/vouchers/LEGACY002', { code: 'LEGACY002', plan_id: '1', status: 'sold' });
  await store.setDoc('/vouchers/PENDING01', { code: 'PENDING01', plan_id: '1', status: 'available', mikrotik_synced: false });
  await store.setDoc('/vouchers/DONE00001', { code: 'DONE00001', plan_id: '1', status: 'available', mikrotik_synced: true });

  await store.setDoc('/ip_bindings/AA:BB:CC:00:00:01', { mac_address: 'AA:BB:CC:00:00:01', type: 'bypassed', is_active: 1 });
  await store.setDoc('/ip_bindings/AA:BB:CC:00:00:02', { mac_address: 'AA:BB:CC:00:00:02', type: 'bypassed', is_active: 1, mikrotik_synced: false });

  assert.equal((await store.ensureSqliteRebuilt(db)).rebuilt, true);
  assert.deepEqual(db.prepare('SELECT mikrotik_synced s FROM ip_bindings ORDER BY mac_address').all().map((r) => r.s), [1, 0]);
  const flags = Object.fromEntries(db.prepare('SELECT code, mikrotik_synced s FROM vouchers').all().map((r) => [r.code, r.s]));
  assert.deepEqual(flags, { LEGACY001: 1, LEGACY002: 1, PENDING01: 0, DONE00001: 1 });

  const app = express();
  app.use('/api/mikrotik', require('../src/routes/mikrotik'));
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const rsc = await (await fetch(`http://127.0.0.1:${srv.address().port}/api/mikrotik/sync/vouchers.rsc?token=${process.env.MIKROTIK_SYNC_TOKEN}`)).text();
  assert.ok(rsc.includes('PENDING01'), 'la ficha pendiente explícita se envía');
  assert.ok(!/LEGACY00|DONE00001/.test(rsc), 'las fichas históricas no se reenvían al router');
  assert.ok(rsc.includes('AA:BB:CC:00:00:02') && !rsc.includes('AA:BB:CC:00:00:01'), 'el binding histórico no se reenvía');

  console.log('OK reconstrucción: sin reaprovisionamiento masivo de fichas históricas');
  srv.close();
  process.exit(0);
})().catch((e) => { console.error(e.message); process.exit(1); });
