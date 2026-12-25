'use strict';
// Filtro ligero de punta a punta en el servidor (Emulator): el router informa que falta, se le envía el complemento una sola vez,
// confirma, y a partir de ahí el portal entrega el acceso temporal para pagar.
//   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-acceso-ligero-ruta.cjs"
const assert = require('node:assert/strict');
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido');
for (const k of ['FIREBASE_SERVICE_ACCOUNT', 'GEMINI_API_KEY', 'WHATSAPP_TOKEN', 'MIKROTIK_PASS']) process.env[k] = ' ';
delete process.env.ENABLE_PAYMENT_ACCESS_INSTALL; delete process.env.ENABLE_PAYMENT_ACCESS_LITE;
const TOK = 'token-router-sync-32-chars-minimum-A', NEXT = 'token-reserva-sync-32-chars-minimum-B';
Object.assign(process.env, {
  NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'demo-royota-lab', DB_PATH: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'royota-al-')), 'f.db'),
  ADMIN_PASS: 'LabAdminPass!2026', JWT_SECRET: 'al-jwt-secret-min-32-characters-long!!', MIKROTIK_SYNC_TOKEN: TOK, MIKROTIK_SYNC_TOKEN_NEXT: NEXT, MIKROTIK_CLOUD_SYNC_ONLY: 'true',
  ENABLE_PAYMENT_ACCESS_PROBE: 'true',
});
// Reloj adelantable: la verificación va una vez por minuto. Cerca de la medianoche de Colombia se adelanta para no cruzarla.
const real = Date.now, RealDate = Date; let extra = 0;
{ const h = (new RealDate(real() - 5 * 3600_000)).getUTCHours(); if (h >= 22) extra = 3 * 3600_000; }
Date.now = () => real() + extra;
global.Date = class extends RealDate { constructor(...a) { if (a.length) super(...a); else super(Date.now()); } static now() { return real() + extra; } };
const avanza = (s) => { extra += s * 1000; };

const express = require('express');
const store = require('../src/services/firestore-store');
const ok = (m) => console.log('OK', m);
const MAC = 'AA:BB:CC:11:22:33', REF = 'RYT-AL-1';

(async () => {
  const app = express(); app.use(express.json());
  app.use('/api/mikrotik', require('../src/routes/mikrotik'));
  app.use('/api/vouchers', require('../src/routes/vouchers'));
  const srv = http.createServer(app); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}/api`;
  const H = { headers: { 'X-Sync-Token': TOK } };
  let up = 6 * 3600;
  const reloj = (s) => [s / 3600, (s % 3600) / 60, s % 60].map((x) => String(Math.floor(x)).padStart(2, '0')).join(':');
  const pasa = (s) => { avanza(s); up += s; };
  const sync = async (s = 5) => { pasa(s); return (await fetch(`${base}/mikrotik/sync/vouchers.rsc?u=${reloj(up)}`, H)).text(); };
  const ack = (q) => fetch(`${base}/mikrotik/sync/ack?${q}`, H);
  const estado = async () => (await fetch(`${base}/vouchers/trial/access`)).json();
  const memoria = (f = 204800, v1 = 78) => fetch(`${base}/mikrotik/sync/storage?f=${f}&t=16777216&fr=120&v1=${v1}&hu=372`, H);
  const pide = (ref = REF, mac = MAC) => fetch(`${base}/vouchers/trial/request`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mac, reference: ref }) });
  const VERIF = /payment_access=" \. \$checkoutState/, COMPLETA = /filter add chain="royota-checkout-filter"/;
  const orden = (ref, mac = MAC) => store.setDoc(`/payment_orders/${ref}`, {
    reference: ref, status: 'PENDING', client_mac: mac, plan_id: 'plan-lab', plan_name: 'Plan lab', amount_cop: 5000,
    created_at: new Date().toISOString(), checkout_expires_at: new Date(Date.now() + 3600_000).toISOString(),
  });
  try {
    await orden(REF);
    // El router arranca sano: la revisión del disco termina en un paso.
    const s0 = await sync(); assert.match(s0, /paso de limpieza/);
    await fetch(`${base}/mikrotik/sync/disk-step?n=78&r=0&f=204800&h=0&p=10`, H);
    assert.deepEqual([(await estado()).ready, (await pide()).status], [false, 503]);
    ok('1. Mientras el router no confirma, el portal no entrega acceso temporal (así está hoy)');

    // Tres verificaciones seguidas dicen que falta el complemento. Mientras tanto solo viaja la verificación.
    let vistas = /payment_access=" \. \$checkoutState/.test(s0) ? 1 : 0;
    if (vistas) await ack('payment_access=configuration&pf=complemento0');
    for (let i = 0; i < 40 && vistas < 3; i++) {
      const r = await sync(20); assert.doesNotMatch(r, COMPLETA, 'todavía no');
      if (VERIF.test(r)) { vistas += 1; assert.equal((await ack('payment_access=configuration&pf=complemento0')).status, 200); }
    }
    assert.equal(vistas, 3); assert.deepEqual([(await estado()).state, (await estado()).detail], ['configuration', 'complemento0']);
    // Sin un reporte de memoria reciente no se envía.
    for (let i = 0; i < 5; i++) assert.doesNotMatch(await sync(20), COMPLETA, 'falta el reporte de memoria');
    await memoria(100 * 1024); for (let i = 0; i < 5; i++) assert.doesNotMatch(await sync(20), COMPLETA, 'con 100 KB libres no se envía');
    ok('2. No envía nada hasta confirmar tres veces que falta y tener un reporte reciente con espacio suficiente');

    pasa(61); await memoria(204800);
    let envio = ''; for (let i = 0; i < 6 && !envio; i++) { const r = await sync(20); if (COMPLETA.test(r)) envio = r; }
    assert.ok(envio, 'se envía el complemento');
    assert.equal((envio.match(/filter add chain="royota-checkout-filter"/g) || []).length, 2);
    assert.equal((envio.match(/payment_access=" \. \$checkoutState/g) || []).length, 1, 'una sola confirmación en ese SYNC');
    assert.ok(envio.length < 60_000);
    for (let i = 0; i < 9; i++) assert.doesNotMatch(await sync(20), COMPLETA, 'no lo repite');
    ok('3. Envía el complemento una sola vez, en lugar de la verificación');

    assert.equal((await ack('payment_access=ready&pf=ligero')).status, 200);
    const e1 = await estado(); assert.deepEqual([e1.ready, e1.detail], [true, 'ligero']);
    const p1 = await pide(); assert.equal(p1.status, 202); const j1 = await p1.json(); assert.equal(j1.pending, true); assert.ok(Date.parse(j1.expiresAt) > Date.now());
    const r1 = await sync();
    const m = /hotspot user add name="(P[A-Z0-9]{10})" password="\1" mac-address="AA:BB:CC:11:22:33" profile="royota-checkout"/.exec(r1);
    assert.ok(m, 'el SYNC siguiente crea el usuario temporal');
    assert.match(r1, /comment="ROYOTA checkout filter v2" or comment="ROYOTA checkout filter v1"/);
    assert.equal((await ack(`q=CHECKOUT_${m[1]}&pc=${m[1]}`)).status, 200);
    const p2 = await pide(); assert.equal(p2.status, 200); const j2 = await p2.json(); assert.equal(j2.code, m[1]);
    assert.ok(Date.parse(j2.expiresAt) > Date.now(), 'el portal exige un vencimiento futuro para abrir el pago: ' + j2.expiresAt);
    ok('4. Con el filtro confirmado, el portal recibe el acceso temporal en el SYNC siguiente');

    // El router tiene el filtro pero no el bloqueo de redes sociales: se envía una sola vez y la compra sigue disponible mientras tanto.
    const BLOQUEO = /layer7-protocol add name="royota-pago-bloqueo"/; let bloqueos = 0, verif = 0;
    for (let i = 0; i < 12 && verif < 4; i++) { const r = await sync(20); if (BLOQUEO.test(r)) { bloqueos += 1; assert.equal((r.match(/payment_access=" \. \$checkoutState/g) || []).length, 1); assert.ok(r.length < 60_000); } if (VERIF.test(r)) { verif += 1; await ack('payment_access=ready&pf=ligero'); assert.equal((await estado()).ready, true); } }
    assert.equal(bloqueos, 1); await ack('payment_access=ready&pf=ligero-bloqueo'); const e2 = await estado(); assert.deepEqual([e2.ready, e2.detail], [true, 'ligero-bloqueo']);
    for (let i = 0; i < 40; i++) { const r = await sync(20); assert.doesNotMatch(r, BLOQUEO, 'confirmado: no lo repite'); if (VERIF.test(r)) await ack('payment_access=ready&pf=ligero-bloqueo'); }
    ok('5. Envía el bloqueo de redes sociales una vez, sin cerrar la compra, y no lo repite cuando el router lo confirma');

    // Si el router deja de confirmar, a los tres minutos se vuelve a cerrar.
    pasa(181); assert.equal((await estado()).ready, false);
    await orden('RYT-AL-2', 'AA:BB:CC:11:22:44'); assert.equal((await pide('RYT-AL-2', 'AA:BB:CC:11:22:44')).status, 503);
    ok('6. Sin confirmación durante tres minutos el acceso temporal se cierra solo');

    // Un router sin las 78 reglas de base nunca recibe el complemento.
    for (let i = 0; i < 30; i++) { pasa(30); await memoria(204800); const r = await sync(20); assert.doesNotMatch(r, COMPLETA); if (VERIF.test(r)) await ack('payment_access=configuration&pf=reglas60'); }
    assert.equal((await estado()).detail, 'reglas60');
    ok('7. Si al router le faltan reglas de base no se le escribe nada y el estado lo informa');
  } finally { srv.close(); }
  console.log('OK test-acceso-ligero-ruta');
  setTimeout(() => process.exit(process.exitCode || 0), 200);
})().catch((e) => { console.error('FALLO', e && e.stack || e); process.exit(1); });
