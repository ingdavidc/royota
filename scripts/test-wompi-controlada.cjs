'use strict';
/**
 * Compra controlada Wompi (Emulator + Wompi simulado). No usa llaves ni red reales.
 *   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-wompi-controlada.cjs"
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs'), http = require('node:http'), https = require('node:https'), os = require('node:os'), path = require('node:path');
const { EventEmitter } = require('node:events');

assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido');
for (const k of ['FIREBASE_SERVICE_ACCOUNT', 'GEMINI_API_KEY', 'WHATSAPP_TOKEN', 'MIKROTIK_PASS']) process.env[k] = ' ';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'royota-wc-'));
const TESTKEY = 'clave-prueba-controlada-0123456789';
Object.assign(process.env, {
  NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'demo-royota-lab', DB_PATH: path.join(tmp, 'f.db'), ADMIN_PASS: 'LabAdminPass!2026',
  JWT_SECRET: 'wc-jwt-secret-min-32-characters-long!!', MIKROTIK_SYNC_TOKEN: 'wc-sync-token-32-chars-minimum!!!!',
  ENABLE_LIVE_WOMPI_PAYMENTS: 'false', ENABLE_ROUTER_INFRA_CHANGES: 'false', WOMPI_CONTROLLED_TEST_KEY: TESTKEY,
  WOMPI_PROD_PUBLIC_KEY: 'pub_prod_lab', WOMPI_PROD_EVENTS_SECRET: 'lab-events-secret', WOMPI_PROD_PRIVATE_KEY: 'lab-private-key', WOMPI_SANDBOX_EVENTS_SECRET: ' ',
});

// Wompi simulado: intercepta https hacia production.wompi.co
const wompiCalls = [];
https.request = function (url, options, cb) {
  const u = typeof url === 'string' || url instanceof URL ? new URL(url) : null;
  const opts = u ? options || {} : url; const host = u ? u.hostname : opts.hostname || opts.host;
  assert.equal(host, 'production.wompi.co', 'solo Wompi producción simulado');
  const req = new EventEmitter(); let body = '';
  req.write = (d) => { body += d; }; req.setTimeout = () => req; req.destroy = () => {};
  req.end = (d) => {
    if (d) body += d;
    const hdr = opts.headers || {}; wompiCalls.push({ auth: hdr.Authorization, body: body ? JSON.parse(body) : null });
    const res = new EventEmitter(); res.statusCode = 201; res.headers = {}; res.setEncoding = () => {};
    const cbk = cb || (typeof options === 'function' ? options : null); if (cbk) cbk(res); req.emit('response', res);
    process.nextTick(() => { res.emit('data', JSON.stringify({ data: { id: 'lnk_' + wompiCalls.length } })); res.emit('end'); });
  };
  return req;
};
const express = require('express');
(async () => {
  const say = (s) => process.stdout.write(s + '\n');
  const origFetch = global.fetch;
  global.fetch = async (url, o) => { assert.ok(/^http:\/\/(127\.0\.0\.1|localhost)/.test(String(url)), 'red externa: ' + url); return origFetch(url, o); };
  const store = require('../src/services/firestore-store');
  const app = express(); app.use(express.json()); app.use('/api/payments', require('../src/routes/payments'));
  const srv = http.createServer(app); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}/api/payments`;
  const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const event = (tx, secret = 'lab-events-secret') => { const ts = Math.floor(Date.now() / 1000); const properties = ['transaction.id', 'transaction.status', 'transaction.amount_in_cents']; return { event: 'transaction.updated', data: { transaction: tx }, timestamp: ts, signature: { properties, checksum: crypto.createHash('sha256').update(`${tx.id}${tx.status}${tx.amount_in_cents}${ts}${secret}`).digest('hex') } }; };

  await store.setDoc('/plans/p1', { id: 'p1', name: '1 Hora Basico', duration: '1h', price: 2000, speed_limit: '2M/3M', is_active: 1, profile_name: 'perfil-1h' });
  await store.setDoc('/plans/p5', { id: 'p5', name: '5 Horas Basico', duration: '5h', price: 5000, speed_limit: '2M/3M', is_active: 1, profile_name: 'perfil-5h' });
  for (const [i, pid] of [['A', 'p1'], ['B', 'p1'], ['C', 'p5']]) await store.setDoc(`/vouchers/WSP-LAB${i}`, { code: `WSP-LAB${i}`, plan_id: pid, status: 'available', pool_type: 'bot_pool', mikrotik_synced: true });
  const settings = (v) => store.setDoc('/settings/general', { online_purchase_active: v });
  await settings('0');

  // 1. Con ENABLE_LIVE=false todo sigue pausado, incluso con la clave de prueba
  let r = await post('/wompi/create-order', { plan_name: '1 Hora Basico' }, { 'X-Royota-Test': TESTKEY });
  assert.ok([403, 422].includes(r.status)); assert.equal(wompiCalls.length, 0);
  say('OK 1. ENABLE_LIVE=false: ninguna orden real (ni con clave de prueba)');

  process.env.ENABLE_LIVE_WOMPI_PAYMENTS = 'true';
  store.invalidateSettingsCache && store.invalidateSettingsCache();
  // 2. Público apagado: sin clave o con clave errónea, no se crea nada
  for (const h of [{}, { 'X-Royota-Test': 'incorrecta-incorrecta-incorrecta' }, { 'X-Royota-Test': '' }]) {
    r = await post('/wompi/create-order', { plan_name: '5 Horas Basico' }, h); assert.equal(r.status, 403);
  }
  assert.equal(wompiCalls.length, 0);
  say('OK 2. Compras públicas apagadas: sin clave / clave errónea → 403, Wompi no se contacta');

  // 3. Con clave: orden real de $2.000 (por debajo del mínimo público) usando la llave de producción
  r = await post('/wompi/create-order', { plan_name: '1 Hora Basico' }, { 'X-Royota-Test': TESTKEY });
  assert.equal(r.status, 201, JSON.stringify(await r.clone().json()));
  const created = (await r.json()).order;
  assert.equal(created.mode, 'production'); assert.equal(created.amount, 2000);
  assert.equal(wompiCalls.length, 1); assert.equal(wompiCalls[0].auth, 'Bearer lab-private-key');
  assert.equal(wompiCalls[0].body.amount_in_cents, 200000); assert.equal(wompiCalls[0].body.single_use, true);
  const ref = created.reference;
  assert.equal((await store.getDoc(`/payment_orders/${ref}`)).wompi_mode, 'production');
  say('OK 3. Con clave: orden de $2.000 en modo producción, enlace de un solo uso, llave de producción');

  // 4. Webhook: firma inválida, monto distinto y pago correcto
  const linkId = created.linkId || (await store.getDoc(`/payment_orders/${ref}`)).link_id;
  const tx = { id: 'tx-real-1', status: 'APPROVED', amount_in_cents: 200000, currency: 'COP', reference: ref, payment_link_id: linkId, payment_method_type: 'NEQUI' };
  assert.equal((await post('/wompi-webhook', event(tx, 'otro'))).status, 400);
  const bad = await post('/wompi-webhook', event({ ...tx, id: 'tx-bad', amount_in_cents: 100 })); assert.equal(bad.status, 200);
  assert.notEqual((await store.getDoc(`/payment_orders/${ref}`)).status, 'APPROVED');
  const pool = async () => (await Promise.all(['A', 'B', 'C'].map((i) => store.getDoc(`/vouchers/WSP-LAB${i}`)))).filter((v) => v.status === 'sold');
  assert.equal((await pool()).length, 0, 'monto distinto: sin entrega');
  const ok = await post('/wompi-webhook', event(tx)); assert.equal(ok.status, 200);
  const order = await store.getDoc(`/payment_orders/${ref}`);
  assert.equal(order.status, 'APPROVED'); assert.match(order.voucher_code, /^WSP-LAB[AB]$/);
  assert.equal((await pool()).length, 1);
  say('OK 4. Firma inválida 400; monto distinto sin entrega; pago correcto entrega 1 ficha del plan ' + order.voucher_code.replace(/.$/, '*'));

  // 5. Duplicados: mismo evento repetido, evento concurrente y otra transacción para la misma orden
  await Promise.all([post('/wompi-webhook', event(tx)), post('/wompi-webhook', event(tx)), post('/wompi-webhook', event(tx))]);
  await post('/wompi-webhook', event({ ...tx, id: 'tx-real-2' }));
  const st = await (await fetch(`${base}/wompi/status/${ref}`)).json();
  assert.equal((await pool()).length, 1, 'una sola ficha vendida'); assert.equal((await store.getDoc(`/payment_orders/${ref}`)).voucher_code, order.voucher_code);
  const sales = await store.runQuery({ from: [{ collectionId: 'sales' }] });
  assert.equal(sales.filter((s) => /^wompi_/.test(s.payment_method || '')).length, 1, 'una sola venta');
  say('OK 5. Eventos repetidos, simultáneos y segunda transacción: 1 ficha, 1 venta; el estado del portal devuelve la misma ficha (' + (st.order?.voucher_code || st.voucher_code ? 'sí' : 'no') + ')');

  // 6. Público abierto: se aplica el mínimo de $5.000 y la clave deja de ser necesaria
  await settings('1'); store.invalidateSettingsCache && store.invalidateSettingsCache();
  r = await post('/wompi/create-order', { plan_name: '1 Hora Basico' }); assert.equal(r.status, 422);
  r = await post('/wompi/create-order', { plan_name: '5 Horas Basico' }); assert.equal(r.status, 201);
  say('OK 6. Con compras públicas abiertas: mínimo $5.000 vigente (2.000 → 422, 5.000 → 201)');

  // 7. Credenciales incompletas
  await settings('0'); store.invalidateSettingsCache && store.invalidateSettingsCache();
  const cfg = require('../src/config'); const saved = cfg.wompi.production.privateKey; cfg.wompi.production.privateKey = '';
  r = await post('/wompi/create-order', { plan_name: '1 Hora Basico' }, { 'X-Royota-Test': TESTKEY }); assert.equal(r.status, 503); cfg.wompi.production.privateKey = saved;
  say('OK 7. Sin llave privada: 503, no se contacta a Wompi');
  srv.closeAllConnections(); srv.close(); setTimeout(() => process.exit(0), 800);
})().catch((e) => { process.stdout.write('FALLO: ' + e.stack + '\n'); process.exit(1); });
