'use strict';
// Reserva de fichas para ventas en línea (Emulator): muchas ventas no deben ocultar las fichas listas ni crear de más en el router.
//   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-reserva-enlinea.cjs"
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido');
for (const k of ['FIREBASE_SERVICE_ACCOUNT', 'GEMINI_API_KEY', 'WHATSAPP_TOKEN', 'MIKROTIK_PASS']) process.env[k] = ' ';
Object.assign(process.env, {
  NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'demo-royota-lab', DB_PATH: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'royota-re-')), 'f.db'),
  ADMIN_PASS: 'LabAdminPass!2026', JWT_SECRET: 're-jwt-secret-min-32-characters-long!!', MIKROTIK_SYNC_TOKEN: 're-sync-token-32-chars-minimum!!!!',
});
const store = require('../src/services/firestore-store');
const { runQuery } = store;
const ok = (m) => console.log('OK', m), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const plan = (id, name, price) => ({ id, name, duration: '5h', price, speed_limit: '2M/3M', is_active: 1, shared_users: 1, profile_name: 'perfil-' + id });
const fichas = async (campo, valor) => runQuery({ from: [{ collectionId: 'vouchers' }], where: { fieldFilter: { field: { fieldPath: campo }, op: 'EQUAL', value: { stringValue: valor } } }, limit: 1000 });
const n = (x, k) => String(x).padStart(k, '0');

(async () => {
  const P = [plan('p5', '5 Horas Basico', 5000), plan('p1', '1 Dia Basico', 10000)];
  for (const p of P) await store.setDoc('/plans/' + p.id, p);
  // 150 ya vendidas, con códigos que van antes en el orden de lectura, y 5 listas por plan al final.
  const alta = (code, x) => store.setDoc('/vouchers/' + code, { code, pool_type: 'bot_pool', mikrotik_synced: true, plan_id: 'p5', plan_name: '5 Horas Basico', ...x });
  await Promise.all(Array.from({ length: 150 }, (_, i) => alta(`WSP-A${n(i, 4)}`, { status: i % 3 ? 'sold' : 'expired' })));
  await Promise.all(P.flatMap((p, k) => Array.from({ length: 5 }, (_, i) => alta(`WSP-Z${k}${n(i, 3)}`, { status: 'available', plan_id: p.id, plan_name: p.name }))));

  assert.deepEqual(await store.ensurePoolsStocked({ force: true }), { botCreated: 0 });
  assert.equal((await fichas('pool_type', 'bot_pool')).length, 160);
  ok('1. Con 150 vendidas acumuladas, la reserva completa se reconoce y no se crean fichas de más');

  const v = await store.claimBotPoolVoucherSSOT({ plan: P[0], senderPhone: '', paymentId: 'tx-1', paymentRef: 'RYT-RE-1', paymentMethod: 'wompi' });
  assert.match(v.code, /^WSP-Z0/); assert.equal(v.instantReady, true); await sleep(600);
  const todas = await fichas('pool_type', 'bot_pool'); assert.equal(todas.length, 161, 'una venta repone una sola ficha');
  assert.equal(todas.filter((x) => x.status === 'available' && x.plan_id === 'p5').length, 5);
  ok('2. Una venta entrega una ficha que ya está en el router y repone solo una');

  // Una reserva vacía de verdad: se crea al momento y se repone.
  for (const x of await fichas('plan_id', 'p1')) await store.setDoc('/vouchers/' + x.code, { status: 'sold' });
  const w = await store.claimBotPoolVoucherSSOT({ plan: P[1], senderPhone: '', paymentId: 'tx-2', paymentRef: 'RYT-RE-2', paymentMethod: 'wompi' });
  assert.equal(w.instantReady, false); await sleep(900);
  assert.equal((await fichas('plan_id', 'p1')).filter((x) => x.status === 'available').length, 5);
  assert.deepEqual(await store.ensurePoolsStocked({ force: true }), { botCreated: 0 });
  ok('3. Con la reserva vacía la ficha se crea al momento y la reserva vuelve a cinco');
  console.log('OK test-reserva-enlinea'); process.exit(0);
})().catch((e) => { console.error('FALLO', e && e.stack || e); process.exit(1); });
