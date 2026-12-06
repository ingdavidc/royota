'use strict';
/**
 * Entrega y recuperación de ficha por WhatsApp (cola whatsapp_outbox) (Emulator + Wompi simulado). No usa llaves ni red reales.
 *   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-whatsapp-ficha.cjs"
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

  await store.setDoc('/plans/p1', { id: 'p1', name: '5 Horas Basico', duration: '5h', price: 5000, speed_limit: '2M/3M', is_active: 1, profile_name: 'perfil-5h' });
  for (const i of ['A', 'B']) await store.setDoc(`/vouchers/WSP-LAB${i}`, { code: `WSP-LAB${i}`, plan_id: 'p1', status: 'available', pool_type: 'bot_pool', mikrotik_synced: true });
  await store.setDoc('/settings/general', { online_purchase_active: '1' });
  process.env.ENABLE_LIVE_WOMPI_PAYMENTS = 'true'; process.env.WA_DELIVERY_RATE_PER_MIN = '100';
  const mk = async () => { const r = await post('/wompi/create-order', { plan_name: '5 Horas Basico' }); assert.equal(r.status, 201); const o = (await r.json()).order; return { ref: o.reference, link: (await store.getDoc('/payment_orders/' + o.reference)).link_id }; };
  const paid = await mk(), unpaid = await mk();
  const tx = { id: 'tx-wa-1', status: 'APPROVED', amount_in_cents: 500000, currency: 'COP', reference: paid.ref, payment_link_id: paid.link, payment_method_type: 'CARD' };
  assert.equal((await post('/wompi-webhook', event(tx))).status, 200);
  const order = await store.getDoc('/payment_orders/' + paid.ref); assert.equal(order.status, 'APPROVED'); const code = order.voucher_code;
  const wa = (b) => post('/wompi/whatsapp-delivery', b);
  const outbox = async (id) => store.getDoc('/whatsapp_outbox/' + id);

  assert.equal((await wa({ reference: paid.ref, phone: '3001234567', consent: false })).status, 400);
  assert.equal((await wa({ reference: paid.ref, phone: '12345', consent: true })).status, 400);
  assert.equal((await wa({ reference: 'RYT-NOEXISTE-1', phone: '3001234567', consent: true })).status, 404);
  assert.equal((await wa({ reference: unpaid.ref, phone: '3001234567', consent: true })).status, 409);
  assert.equal(await outbox('ficha_' + unpaid.ref), null);
  say('OK 1. Sin consentimiento, número inválido, orden inexistente o sin pago confirmado: nada se encola');

  let r = await wa({ reference: paid.ref, phone: '300 123 4567', consent: true }); assert.equal(r.status, 200); assert.equal((await r.json()).queued, true);
  const box = await outbox('ficha_' + paid.ref);
  assert.equal(box.target, '573001234567'); assert.equal(box.sent, false); assert.equal(box.attempts, 0);
  for (const piece of [code, '5 Horas Basico', '2M/3M', '5 horas', '$5.000', 'medianoche', 'primer dispositivo', 'recuperar mi ficha']) assert.ok(box.message.includes(piece), 'falta en el mensaje: ' + piece);
  assert.ok(!/wompi|gemini/i.test(box.message));
  assert.equal((await store.getDoc('/payment_orders/' + paid.ref)).whatsapp_phone, '573001234567');
  say('OK 2. Mensaje en cola con código, plan, velocidad, duración, precio y condiciones; número guardado con consentimiento');

  r = await wa({ reference: paid.ref, phone: '3001234567', consent: true }); assert.equal((await r.json()).duplicate, true);
  assert.equal((await wa({ reference: paid.ref, phone: '3109998888', consent: true })).status, 409);
  const outs = await store.runQuery({ from: [{ collectionId: 'whatsapp_outbox' }] });
  assert.equal(outs.filter((o) => o.kind === 'ficha').length, 1);
  say('OK 3. Repetir la solicitud no duplica el mensaje; otro número para la misma compra se rechaza');

  const { getWifiReply } = require('../src/services/whatsapp-support');
  const facts = async () => ({ kiosks: [], plans: [], onlinePaymentAvailable: true });
  const ask = (phone, text) => getWifiReply({ id: 'm' + Math.random(), key: 'k' + phone, jid: phone + '@s.whatsapp.net', phone, text, getFacts: facts });
  assert.ok((await ask('573001234567', 'hola perdí mi ficha, quiero recuperarla')).includes(code));
  assert.ok(!(await ask('573109998888', 'quiero recuperar mi ficha')).includes(code));
  assert.ok(!(await ask('573001234567', 'mi ficha no funciona')).includes(code), '«mi ficha no funciona» es un reclamo, no una recuperación');
  await store.setDoc('/vouchers/' + code, { status: 'expired' });
  assert.match(await ask('573001234567', 'recuperar mi ficha'), /venció/);
  assert.match(await ask('573001234567', 'como pago'), /en línea/);
  say('OK 4. Recuperación: solo el número registrado recibe el código; ficha vencida se informa; los reclamos siguen su flujo; texto de pago refleja compras abiertas');

  process.env.WA_DELIVERY_RATE_PER_MIN = '3'; let last; for (let i = 0; i < 1; i++) last = await wa({ reference: 'RYT-NOEXISTE-1', phone: '3001234567', consent: true });
  assert.equal(last.status, 429);
  say('OK 5. Límite de peticiones por IP');
  srv.closeAllConnections(); srv.close(); setTimeout(() => process.exit(0), 800);
})().catch((e) => { process.stdout.write('FALLO: ' + e.stack + String.fromCharCode(10)); process.exit(1); });
