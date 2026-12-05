'use strict';
/**
 * Fase A: compras nuevas pausadas, pagos anteriores recibidos para revisión, y ADMIN_PASS nunca impresa.
 *   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-fase-a-payments.cjs"
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido');
// Aislamiento: dotenv no sobrescribe variables ya definidas. Secretos ficticios.
for (const k of ['FIREBASE_SERVICE_ACCOUNT', 'GEMINI_API_KEY', 'WHATSAPP_TOKEN', 'MIKROTIK_PASS', 'ADMIN_PASS']) process.env[k] = ' ';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'royota-pay-'));
Object.assign(process.env, {
  NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'demo-royota-lab', DB_PATH: path.join(tmp, 'fichas.db'),
  JWT_SECRET: 'paytest-jwt-secret-min-32-characters-long', MIKROTIK_SYNC_TOKEN: 'paytest-sync-token-32-chars-minimum',
  ENABLE_LIVE_WOMPI_PAYMENTS: 'false', ENABLE_ROUTER_INFRA_CHANGES: 'false',
  WOMPI_PROD_EVENTS_SECRET: 'lab-events-secret', WOMPI_PROD_PRIVATE_KEY: 'lab-private-key', WOMPI_SANDBOX_EVENTS_SECRET: ' ',
});

const express = require('express');

(async () => {
  const logs = [];
  const originals = {};
  for (const m of ['log', 'warn', 'error']) {
    originals[m] = console[m];
    console[m] = (...a) => logs.push(a.map(String).join(' '));
  }
  const say = (s) => originals.log(s);
  const config = require('../src/config');
  const db = require('../src/database').getDb();
  assert.ok(config.admin.generatedBootstrapPass && config.admin.pass.length > 10);
  assert.ok(logs.some((l) => l.includes('ADMIN_PASS no configurada')));
  assert.ok(!logs.some((l) => l.includes(config.admin.pass)), 'la clave aleatoria no debe aparecer en logs');
  say('OK 1. Sin ADMIN_PASS no se imprime ninguna contraseña');

  let failOrderRead = false;
  const origFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    assert.ok(/^http:\/\/(127\.0\.0\.1|localhost)/.test(String(url)), 'petición fuera del laboratorio');
    if (failOrderRead && String(url).includes('/documents/payment_orders/')) return new Response('{"error":{"code":503}}', { status: 503 });
    return origFetch(url, opts);
  };

  const store = require('../src/services/firestore-store');
  const app = express();
  app.use(express.json());
  app.use('/api/payments', require('../src/routes/payments'));
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}/api/payments`;
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const event = (tx, secret = 'lab-events-secret') => {
    const timestamp = Math.floor(Date.now() / 1000);
    const properties = ['transaction.id', 'transaction.status', 'transaction.amount_in_cents'];
    const checksum = crypto.createHash('sha256').update(`${tx.id}${tx.status}${tx.amount_in_cents}${timestamp}${secret}`).digest('hex');
    return { event: 'transaction.updated', data: { transaction: tx }, timestamp, signature: { properties, checksum } };
  };

  await store.setDoc('/plans/5', { id: '5', name: '5 Horas Basico', duration: '5h', price: 5000, speed_limit: '2M/3M', is_active: 1 });
  await store.setDoc('/vouchers/PAYSTOCK1', { code: 'PAYSTOCK1', plan_id: '1', status: 'available' });
  await store.setDoc('/payment_orders/RYT-OLD-1', { reference: 'RYT-OLD-1', wompi_mode: 'production', status: 'PENDING', amount_in_cents: 500000, plan_id: '1', link_id: 'lnk1' });

  const create = await post('/wompi/create-order', { plan_name: '5 Horas Basico' });
  assert.equal(create.status, 403);
  say('OK 2. No se crean compras nuevas aunque existan llaves de recepción');

  const tx = { id: 'tx-old-1', status: 'APPROVED', amount_in_cents: 500000, currency: 'COP', reference: 'x', payment_link_id: 'lnk1' };
  assert.equal((await post('/wompi-webhook', event(tx, 'otro-secreto'))).status, 400);
  failOrderRead = true;
  assert.equal((await post('/wompi-webhook', event({ ...tx, reference: 'RYT-OLD-1' }))).status, 500, 'error de lectura: Wompi debe reintentar');
  failOrderRead = false;
  const ok = await post('/wompi-webhook', event(tx));
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).status, 'PENDING_REVIEW');
  assert.equal((await store.getDoc('/wompi_payment_reviews/RYT-OLD-1')).status, 'PENDING_REVIEW');
  assert.equal((await store.getDoc('/payment_orders/RYT-OLD-1')).status, 'PENDING_REVIEW');
  assert.equal((await store.getDoc('/vouchers/PAYSTOCK1')).status, 'available', 'sin entrega automática');
  say('OK 3. Pago anterior: firma inválida 400, fallo de lectura 500, válido queda en revisión sin entregar ficha');

  const orphan = { id: 'tx-orphan-9', status: 'APPROVED', amount_in_cents: 800000, currency: 'COP', reference: 'desconocida', payment_link_id: 'nada' };
  for (let i = 0; i < 2; i++) assert.equal((await post('/wompi-webhook', event(orphan))).status, 200);
  assert.equal((await store.getDoc('/wompi_payment_reviews/TX_tx-orphan-9')).status, 'ORDER_NOT_FOUND');
  say('OK 4. Pago sin orden queda registrado para conciliación (idempotente)');

  config.wompi.production.eventsSecret = '';
  assert.equal((await post('/wompi-webhook', event(tx))).status, 400);
  say('OK 5. Sin secreto de eventos el webhook rechaza todo');
  srv.closeAllConnections();
  srv.close();
  setTimeout(() => process.exit(0), 800);
})().catch((e) => { process.stdout.write(`FALLO: ${e.stack}\n`); process.exit(1); });
