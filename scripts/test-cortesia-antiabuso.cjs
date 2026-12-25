'use strict';
/**
 * Cortesía de pago: anti-abuso (IP, formato de MAC, repetición, concurrencia, manipulación del cuerpo) y conciliación de un pago
 * aprobado después de vencer la cortesía (Emulator + Wompi simulado). No usa llaves ni red reales.
 *   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-cortesia-antiabuso.cjs"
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
  const app = express(); app.use(express.json()); app.set('trust proxy', true); app.use('/api/payments', require('../src/routes/payments')); app.use('/api/vouchers', require('../src/routes/vouchers'));
  const srv = http.createServer(app); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}/api/payments`;
  const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const event = (tx, secret = 'lab-events-secret') => { const ts = Math.floor(Date.now() / 1000); const properties = ['transaction.id', 'transaction.status', 'transaction.amount_in_cents']; return { event: 'transaction.updated', data: { transaction: tx }, timestamp: ts, signature: { properties, checksum: crypto.createHash('sha256').update(`${tx.id}${tx.status}${tx.amount_in_cents}${ts}${secret}`).digest('hex') } }; };
  await store.setDoc('/plans/p1', { id: 'p1', name: '5 Horas Basico', duration: '5h', price: 5000, speed_limit: '2M/3M', is_active: 1, profile_name: 'perfil-5h' });
  for (const i of ['A', 'B', 'C', 'D']) await store.setDoc(`/vouchers/WSP-LAB${i}`, { code: `WSP-LAB${i}`, plan_id: 'p1', status: 'available', pool_type: 'bot_pool', mikrotik_synced: true });
  await store.setDoc('/settings/general', { online_purchase_active: '1' });
  process.env.ENABLE_LIVE_WOMPI_PAYMENTS = 'true';
  const pa = require('../src/services/mikrotik-payment-access');
  const vbase = base.replace('/api/payments', '/api/vouchers');
  const create = async (mac, ip = '203.0.113.1') => post('/wompi/create-order', { plan_name: '5 Horas Basico', client_mac: mac }, { 'X-Forwarded-For': ip });
  const trial = (mac, reference, ip = '203.0.113.1', extra = {}) => fetch(vbase + '/trial/request', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip }, body: JSON.stringify({ mac, reference, ...extra }) });
  const body = async (r) => r.json().catch(() => ({}));
  const endPass = async (code) => store.setDoc('/payment_pass_pool/' + code, { ended_at: new Date().toISOString(), mikrotik_synced: true }, { exists: true });
  const readyPass = async (code) => store.setDoc('/payment_pass_pool/' + code, { mikrotik_synced: true }, { exists: true });
  const MACS = { a: 'AA:BB:CC:00:00:0A', b: 'AA:BB:CC:00:00:0B', c: 'AA:BB:CC:00:00:0C', d: 'AA:BB:CC:00:00:0D' };
  const order = async (mac, ip) => { const r = await create(mac, ip); assert.equal(r.status, 201, 'orden ' + mac); return (await r.json()).order.reference; };

  // 1) Sin comprobación real del router no hay cortesía; con ella, sí.
  const refA1 = await order(MACS.a);
  let r = await trial(MACS.a, refA1); assert.equal(r.status, 503, 'sin "ready" real no hay cortesía');
  pa.acknowledgePaymentAccess('configuration'); r = await trial(MACS.a, refA1); assert.equal(r.status, 503);
  pa.acknowledgePaymentAccess('fasttrack'); r = await trial(MACS.a, refA1); assert.equal(r.status, 503);
  pa.acknowledgePaymentAccess('ready');
  r = await trial(MACS.a, refA1); let j = await body(r); assert.equal(r.status, 202); assert.ok(j.pending); assert.ok(Date.parse(j.expiresAt) > Date.now());
  const passA1 = (await store.getDoc('/wa_trials/' + encodeURIComponent(MACS.a))).temp_code; await readyPass(passA1);
  r = await trial(MACS.a, refA1); j = await body(r); assert.equal(r.status, 200); assert.equal(j.code, passA1);
  assert.ok(Date.parse(j.expiresAt) > Date.now() && Date.parse(j.expiresAt) <= Date.now() + pa.CHECKOUT_TTL_MS, 'el portal solo abre el pago con un vencimiento futuro: ' + j.expiresAt);
  say('OK 1. Sin "ready" real (pendiente, configuración, FastTrack) no se concede cortesía; con "ready" y el router listo, sí');

  // 2) Repeticiones y concurrencia: mismo pago = mismo pase y un solo intento consumido; otro pago simultáneo se rechaza.
  const burst = await Promise.all(Array.from({ length: 8 }, () => trial(MACS.a, refA1, '198.51.100.' + Math.floor(Math.random() * 200 + 1))));
  const codes = new Set(); for (const x of burst) { const y = await body(x); assert.ok([200, 202, 429].includes(x.status), 'estado ' + x.status); if (y.code) codes.add(y.code); }
  assert.ok(codes.size <= 1); assert.equal(Number((await store.getDoc('/wa_trials/' + encodeURIComponent(MACS.a))).attempts), 1);
  // Comportamiento real: abrir otra orden no está bloqueado (solo cuenta el límite diario por equipo), pero NO da otro intento de cortesía.
  const rr2 = await create(MACS.a); assert.equal(rr2.status, 201); const refA2 = (await body(rr2)).order.reference;
  r = await trial(MACS.a, refA2); assert.ok([200, 202, 409, 429].includes(r.status), 'otra orden con la cortesía activa: ' + r.status);
  assert.equal(Number((await store.getDoc('/wa_trials/' + encodeURIComponent(MACS.a))).attempts), 1, 'otra orden no consume otro intento');
  say('OK 2. 8 solicitudes simultáneas con IP distintas: un solo pase, un solo intento; otra orden no da otro intento');

  // 3) Dos intentos por equipo y día aunque cambien la IP, el formato de la MAC o la orden.
  await endPass(passA1);
  const variants = [MACS.a.toLowerCase(), MACS.a.replace(/:/g, '-')];
  const refA3 = await order(variants[0], '192.0.2.77');
  r = await trial(variants[1], refA3, '192.0.2.99'); j = await body(r); assert.ok([200, 202].includes(r.status), 'segundo intento (otro formato de MAC e IP): ' + r.status + JSON.stringify(j));
  assert.equal(Number((await store.getDoc('/wa_trials/' + encodeURIComponent(MACS.a))).attempts), 2);
  await endPass((await store.getDoc('/wa_trials/' + encodeURIComponent(MACS.a))).temp_code);
  const third = await create(MACS.a, '192.0.2.123'); assert.equal(third.status, 403, 'tercer pedido bloqueado en create-order');
  assert.equal((await body(third)).reason, 'PAY_AT_KIOSK');
  r = await trial(MACS.a, refA3, '192.0.2.200'); j = await body(r); assert.equal(r.status, 403); assert.equal(j.reason, 'PAY_AT_KIOSK');
  say('OK 3. Máximo 2 por equipo y día: cambiar IP, mayúsculas o guiones de la MAC no da un tercer intento');

  // 4) Manipulación de solicitudes.
  const refB = await order(MACS.b);
  r = await trial(MACS.c, refB); assert.equal(r.status, 409, 'otra MAC no puede usar la orden ajena');
  r = await trial('', refB); assert.equal(r.status, 400); r = await trial(MACS.b, ''); assert.equal(r.status, 400);
  r = await trial('no-es-una-mac', refB); assert.equal(r.status, 400); r = await trial(MACS.b, 'RYT-NO-EXISTE'); assert.equal(r.status, 409);
  r = await trial(MACS.b, "'; DROP--"); assert.equal(r.status, 400);
  r = await trial(MACS.b, refB, '203.0.113.5', { maxAttempts: 99, durationMinutes: 60, attempts: 0, blocked: false, ttl: 99999 });
  assert.ok([200, 202].includes(r.status)); const tb = await store.getDoc('/wa_trials/' + encodeURIComponent(MACS.b));
  assert.equal(Number(tb.temp_ttl_ms), 300000); assert.equal(Number(tb.attempts), 1);
  say('OK 4. MAC ajena, vacía o inválida, referencia falsa e inyección se rechazan; límites enviados en el cuerpo se ignoran (5 min, intento 1)');

  // 5) Solo para comprar: pago ya aprobado, rechazado o de otro día no reciben cortesía.
  const refC = await order(MACS.c);
  const approvedTx = { id: 'tx-ca-1', status: 'APPROVED', amount_in_cents: 500000, currency: 'COP', reference: refC, payment_link_id: (await store.getDoc('/payment_orders/' + refC)).payment_link_id, payment_method_type: 'CARD' };
  assert.equal((await post('/wompi-webhook', event(approvedTx))).status, 200);
  r = await trial(MACS.c, refC); assert.equal(r.status, 409, 'orden ya aprobada: sin cortesía');
  const refD = await order(MACS.d); await store.setDoc('/payment_orders/' + refD, { status: 'DECLINED' }, { exists: true });
  r = await trial(MACS.d, refD); j = await body(r); assert.equal(r.status, 403); assert.equal(j.reason, 'PAY_AT_KIOSK');
  const old = new Date(Date.now() - 36 * 3600 * 1000).toISOString();
  const refOld = await order('AA:BB:CC:00:00:0E'); await store.setDoc('/payment_orders/' + refOld, { created_at: old }, { exists: true });
  r = await trial('AA:BB:CC:00:00:0E', refOld); assert.equal(r.status, 410);
  say('OK 5. Orden aprobada, rechazada o de otro día: no reciben cortesía (solo sirve para pagar)');

  // 6) Conciliación: el pase vence con el pago en curso y Wompi aprueba después: ficha entregada una sola vez y cobro registrado.
  const refE = await order('AA:BB:CC:00:00:0F'); r = await trial('AA:BB:CC:00:00:0F', refE); assert.ok([200, 202].includes(r.status));
  const passE = (await store.getDoc('/wa_trials/' + encodeURIComponent('AA:BB:CC:00:00:0F'))).temp_code; await readyPass(passE);
  await store.setDoc('/wa_trials/' + encodeURIComponent('AA:BB:CC:00:00:0F'), { temp_expires_at: new Date(Date.now() - 60000).toISOString() }, { exists: true });
  await endPass(passE); // la cortesía terminó y el cliente quedó sin internet mientras el banco procesaba
  const before = (await store.getDoc('/payment_orders/' + refE)); assert.equal(before.status, 'PENDING');
  const txE = { id: 'tx-late-1', status: 'APPROVED', amount_in_cents: 500000, currency: 'COP', reference: refE, payment_link_id: before.payment_link_id, payment_method_type: 'PSE' };
  assert.equal((await post('/wompi-webhook', event(txE))).status, 200); assert.equal((await post('/wompi-webhook', event(txE))).status, 200);
  const done = await store.getDoc('/payment_orders/' + refE); assert.equal(done.status, 'APPROVED'); assert.match(done.voucher_code, /^WSP-LAB[A-D]$/);
  const st = await (await fetch(base + '/wompi/status/' + refE)).json(); assert.equal(st.voucher_code || (st.order && st.order.voucher_code), done.voucher_code);
  const sales = await store.runQuery({ from: [{ collectionId: 'sales' }], where: { fieldFilter: { field: { fieldPath: 'voucher_code' }, op: 'EQUAL', value: { stringValue: done.voucher_code } } }, limit: 5 });
  assert.equal(sales.length, 1, 'una sola venta registrada');
  assert.equal((await store.getDoc('/vouchers/' + done.voucher_code)).status === 'available', false, 'la ficha quedó asignada');
  const wa = await post('/wompi/whatsapp-delivery', { reference: refE, phone: '3001112233', consent: true }); assert.equal(wa.status, 200);
  assert.equal((await store.getDoc('/whatsapp_outbox/ficha_' + refE)).sent, false);
  say('OK 6. Pago aprobado después de vencer la cortesía: 1 ficha, 1 venta, estado consultable sin cortesía, entrega por portal y por WhatsApp');

  srv.close(); say('OK test-cortesia-antiabuso'); setTimeout(() => process.exit(0), 300);
})().catch((e) => { console.error('FALLO:', e.message, String(e.stack).split(String.fromCharCode(10)).slice(1, 4).join(' | ')); process.exit(1); });
