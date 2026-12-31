'use strict';
// Fichas de emergencia de punta a punta: tope exacto, alta en el router, venta al activar y anulación de las que nadie usó (Emulator).
//   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-ficha-emergencia.cjs"
const assert = require('node:assert/strict');
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido');
for (const k of ['FIREBASE_SERVICE_ACCOUNT', 'GEMINI_API_KEY', 'WHATSAPP_TOKEN', 'MIKROTIK_PASS']) process.env[k] = ' ';
const TOK = 'token-router-sync-32-chars-minimum-A', H = { headers: { 'X-Sync-Token': TOK } };
Object.assign(process.env, {
  NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'demo-royota-lab', DB_PATH: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'royota-em-')), 'f.db'),
  ADMIN_PASS: 'LabAdminPass!2026', JWT_SECRET: 'em-jwt-secret-min-32-characters-long!!', MIKROTIK_SYNC_TOKEN: TOK, MIKROTIK_CLOUD_SYNC_ONLY: 'true',
});
const real = Date.now; let extra = 0; Date.now = () => real() + extra;
const ok = (m) => console.log('OK', m);

(async () => {
  const express = require('express'), store = require('../src/services/firestore-store'), em = require('../src/services/emergency-vouchers'), { getBogotaDateStr } = require('../src/utils/helpers');
  const { getDoc, setDoc, runQuery } = store;
  const plan = { name: '1 Hora Basico', duration: '1h', price: 2000, speed_limit: '2M/5M', profile_name: 'default', shared_users: 1, is_active: 1 };
  await setDoc('/plans/viejo', plan); await setDoc('/plans/unahora', plan); await setDoc('/plans/gratis', { ...plan, name: 'Cortesia', price: 0 });
  const app = express(); app.use(express.json()); for (const r of ['mikrotik', 'vouchers']) app.use('/api/' + r, require('../src/routes/' + r));
  const srv = http.createServer(app); await new Promise((r) => srv.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${srv.address().port}/api`;
  const hoy = () => getBogotaDateStr(new Date(Date.now())), de = (c) => getDoc('/vouchers/' + c), now = () => Date.now();
  let up = 6 * 3600; const sync = async () => { extra += 5000; up += 5; const r = await fetch(`${base}/mikrotik/sync/vouchers.rsc?u=${[up / 3600, (up % 3600) / 60, up % 60].map((x) => String(Math.floor(x)).padStart(2, '0')).join(':')}`, H); return r.text(); };
  // Busca la orden en las respuestas del SYNC y, si se pide, la confirma como lo hace el router.
  const busca = async (texto) => { for (let i = 0; i < 12; i++) { const t = await sync(); if (t.includes(texto)) return t; } return ''; };
  const confirma = async (t, op, code) => { const b = /[?&]batch=([A-Za-z0-9_-]+)/.exec(t); const r = await fetch(`${base}/mikrotik/sync/ack?q=${op}&vc=${code || ''}${b ? '&batch=' + b[1] : ''}`, H); assert.equal(r.status, 200, await r.text()); };
  try {
    const planes = await em.plansForSale(); assert.deepEqual(planes.map((p) => p.name), ['1 Hora Basico'], 'sin repetidos ni planes gratis');
    const a = await em.create({ plan: planes[0], by: 'vendedor' }); assert.match(a.code, /^E[A-HJKMNP-Z2-9]{6}$/); assert.deepEqual([a.used, a.limit], [1, 20]);
    let v = await de(a.code); assert.deepEqual([v.status, v.pool_type, v.price, v.duration, v.profile_name, v.mikrotik_synced, v.is_sold], ['available', 'emergencia', 2000, '1h', '1 Hora Basico', false, false]);
    assert.equal((await getDoc('/seller_actions/EMERGENCY_' + a.code)).seller_phone, 'vendedor'); assert.equal(await em.waitReady(a.code, { ms: 0 }), false, 'antes de la confirmación no se entrega');
    ok('1. Crea una ficha normal de la caseta, anota quién la pidió y espera al router');

    const t = await busca(`name="${a.code}"`); assert.match(t, new RegExp(`user add name="${a.code}" password="${a.code}" profile="1 Hora Basico" limit-uptime="1h" comment="Ficha emergencia"`));
    await confirma(t, 'CREATE_' + a.code, a.code); assert.equal(await em.waitReady(a.code, { ms: 3000 }), true); assert.equal((await de(a.code)).mikrotik_synced, true);
    ok('2. El router la recibe con su perfil y su tiempo, y al confirmarla queda lista');

    const pool = await runQuery({ from: [{ collectionId: 'vouchers' }], where: { fieldFilter: { field: { fieldPath: 'pool_type' }, op: 'EQUAL', value: { stringValue: 'bot_pool' } } }, limit: 200 });
    assert.ok(!pool.some((x) => x.code === a.code), 'no entra en la reserva de la compra en línea');
    const r = await store.activateVoucherSSOT({ code: a.code, mac: 'AA:BB:CC:00:00:01' }).catch((e) => ({ error: e.message })); assert.equal(r.ok, true, JSON.stringify(r));
    const ventas = await runQuery({ from: [{ collectionId: 'sales' }], where: { fieldFilter: { field: { fieldPath: 'voucher_code' }, op: 'EQUAL', value: { stringValue: a.code } } }, limit: 5 });
    assert.deepEqual(ventas.map((s) => [s.amount, s.payment_method]), [[2000, 'activacion_portal']]);
    ok('3. Al activarla se registra una sola venta de la caseta');

    assert.equal(await em.setLimit({ limit: 4, by: 'jefe' }), true); await assert.rejects(em.setLimit({ limit: 51, by: 'jefe' }));
    const juntas = await Promise.allSettled([1, 2, 3, 4, 5, 6].map(() => em.create({ plan: planes[0], by: 'x' }))); let dadas = juntas.filter((x) => x.value?.code).length;
    assert.ok(dadas >= 1 && dadas <= 3, 'dadas ' + dadas); assert.equal((await getDoc('/emergency_vouchers/' + hoy())).count, 1 + dadas, 'la cuenta es exacta');
    for (; dadas < 3; dadas++) assert.ok((await em.create({ plan: planes[0], by: 'x' })).code); assert.deepEqual(await em.create({ plan: planes[0], by: 'x' }), { full: true, limit: 4 });
    ok('4. El tope se respeta aunque varios pidan a la vez, y el administrador lo cambia');

    const libres = async () => (await runQuery({ from: [{ collectionId: 'vouchers' }], where: { fieldFilter: { field: { fieldPath: 'pool_type' }, op: 'EQUAL', value: { stringValue: 'emergencia' } } }, limit: 50 })).filter((x) => x.status === 'available').map((x) => x.code);
    const viejas = await libres(); assert.equal(viejas.length, 3); const [conf] = viejas; const tc = await busca(`name="${conf}"`); if (tc) await confirma(tc, 'CREATE_' + conf, conf);
    assert.equal(await em.cancelUnused(), 0, 'las de hoy no se tocan'); extra += 24 * 3600_000; const nueva = await em.create({ plan: planes[0], by: 'x' }); assert.equal(nueva.used, 1, 'al otro día empieza de nuevo');
    assert.equal(await em.cancelUnused(), 3); assert.deepEqual(await libres(), [nueva.code]); for (const c of viejas) { v = await de(c); assert.deepEqual([v.status, v.revoked_reason], ['revoked', 'emergencia_sin_usar']); assert.equal(store.hasQueuedOp('CREATE_' + c), false); assert.equal(store.hasQueuedOp('REMOVE_' + c), true); }
    assert.ok(await busca(`user remove [find name="${conf}"]`) || await busca(conf), 'el router recibe la baja'); assert.equal((await de(a.code)).status !== 'revoked', true, 'la que sí se usó no se anula'); assert.equal(await em.cancelUnused(), 0);
    const no = await store.activateVoucherSSOT({ code: conf, mac: 'AA:BB:CC:00:00:02' }); assert.equal(no.ok, false);
    ok('5. Al día siguiente anula solo las que nadie usó y las quita del router');
  } finally { srv.close(); }
  console.log('PRUEBA COMPLETA: ficha de emergencia'); process.exit(0);
})().catch((e) => { console.error('FALLO', e); process.exit(1); });
