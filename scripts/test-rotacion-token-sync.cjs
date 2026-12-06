'use strict';
/**
 * Rotacion del token de Cloud SYNC sin cortar al router: durante la ventana se aceptan el token actual y el siguiente
 * (MIKROTIK_SYNC_TOKEN y MIKROTIK_SYNC_TOKEN_NEXT); un token ajeno se rechaza; al retirar el viejo, solo el nuevo (Emulator).
 *   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-rotacion-token-sync.cjs"
 */
const assert = require('node:assert/strict');
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido');
for (const k of ['FIREBASE_SERVICE_ACCOUNT', 'GEMINI_API_KEY', 'WHATSAPP_TOKEN', 'MIKROTIK_PASS']) process.env[k] = ' ';
const OLD = 'token-viejo-sync-32-chars-minimum!!', NEW = 'token-nuevo-sync-32-chars-minimum!!';
Object.assign(process.env, {
  NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'demo-royota-lab', DB_PATH: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'royota-rt-')), 'f.db'),
  ADMIN_PASS: 'LabAdminPass!2026', JWT_SECRET: 'rt-jwt-secret-min-32-characters-long!!', MIKROTIK_SYNC_TOKEN: OLD, MIKROTIK_CLOUD_SYNC_ONLY: 'true',
});
const express = require('express');
const config = require('../src/config');
const ok = (m) => console.log('OK', m);
(async () => {
  const app = express(); app.use(express.json()); app.use('/api/mikrotik', require('../src/routes/mikrotik'));
  const srv = http.createServer(app); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}/api/mikrotik/sync/vouchers.rsc`;
  const status = async (token) => (await fetch(url, { headers: token ? { 'X-Sync-Token': token } : {} })).status;

  assert.equal(await status(OLD), 200); assert.ok([401, 403].includes(await status('otro-token')));
  ok('1. Solo el token actual funciona; uno ajeno o vacío se rechaza');
  config.mikrotik.syncTokenNext = NEW;
  assert.equal(await status(OLD), 200); assert.equal(await status(NEW), 200); assert.ok([401, 403].includes(await status('otro-token')));
  ok('2. Ventana de rotación: el router sigue con el token viejo y puede pasar al nuevo sin cortes');
  config.mikrotik.syncToken = NEW; config.mikrotik.syncTokenNext = '';
  assert.equal(await status(NEW), 200); assert.ok([401, 403].includes(await status(OLD)));
  ok('3. Rotación completa: el token viejo queda revocado y el nuevo funciona');
  srv.closeAllConnections(); srv.close(); setTimeout(() => process.exit(0), 300);
})().catch((e) => { console.error('FALLO:', e.message); process.exit(1); });
