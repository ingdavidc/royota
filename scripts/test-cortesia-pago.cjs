'use strict';
/**
 * Cortesia de pago: acceso temporal de 8 minutos, maximo 2 por dia (dia de Colombia) y solo para pagar (Emulator).
 *   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-cortesia-pago.cjs"
 */
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido');
for (const k of ['FIREBASE_SERVICE_ACCOUNT', 'GEMINI_API_KEY', 'WHATSAPP_TOKEN', 'MIKROTIK_PASS']) process.env[k] = ' ';
Object.assign(process.env, {
  NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'demo-royota-lab', DB_PATH: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'royota-cp-')), 'f.db'),
  ADMIN_PASS: 'LabAdminPass!2026', JWT_SECRET: 'cp-jwt-secret-min-32-characters-long!!', MIKROTIK_SYNC_TOKEN: 'cp-sync-token-32-chars-minimum!!!!',
});
const store = require(path.join(process.cwd(), 'src/services/firestore-store'));
const { buildCheckoutUser, CHECKOUT_TTL_MS } = require(path.join(process.cwd(), 'src/services/mikrotik-payment-access'));
const ok = (m) => console.log('OK', m);
const MAC = 'AA:BB:CC:11:22:33', MAC2 = 'AA:BB:CC:11:22:34';
const link = new Date(Date.now() + 3600_000).toISOString();
const ask = (mac, ref) => store.requestTempPaymentPassSSOT({ mac, reference: ref, linkExpiresAt: link });

(async () => {
  // 1) Primer intento: pase de 8 minutos para ese equipo.
  const a = await ask(MAC, 'RYT-CP-1');
  assert.equal(a.allowed, true); assert.match(a.tempCode, /^P[A-Z0-9]{10}$/);
  let trial = await store.getDoc('/wa_trials/' + encodeURIComponent(MAC));
  assert.equal(Number(trial.temp_ttl_ms), 480000); assert.equal(Number(trial.attempts), 1);
  ok('1. Primer intento: pase de 8 minutos (480000 ms), intento 1 de 2');

  // 2) Mientras el pase sigue activo, otro pago distinto en el mismo equipo no abre otro pase.
  const b = await ask(MAC, 'RYT-CP-2');
  assert.equal(b.allowed, false); assert.equal(b.reason, 'PAYMENT_IN_PROGRESS');
  const same = await ask(MAC, 'RYT-CP-1');
  assert.equal(same.allowed, true); assert.equal(same.tempCode, a.tempCode);
  ok('2. Mismo pago reutiliza el pase; otro pago simultaneo se rechaza (sin consumir intentos)');

  // 3) Al terminar el pase, segundo intento permitido; el tercero no.
  await store.setDoc('/payment_pass_pool/' + a.tempCode, { ended_at: new Date().toISOString() }, { exists: true });
  const c = await ask(MAC, 'RYT-CP-2');
  assert.equal(c.allowed, true); assert.notEqual(c.tempCode, a.tempCode);
  assert.equal(Number((await store.getDoc('/wa_trials/' + encodeURIComponent(MAC))).attempts), 2);
  await store.setDoc('/payment_pass_pool/' + c.tempCode, { ended_at: new Date().toISOString() }, { exists: true });
  const d = await ask(MAC, 'RYT-CP-3');
  assert.equal(d.allowed, false); assert.equal(d.status, 403); assert.equal(d.reason, 'PAY_AT_KIOSK');
  ok('3. Segundo intento permitido; el tercero se rechaza (PAY_AT_KIOSK, comprar en caseta)');

  // 4) Otro equipo tiene sus propios 2 intentos.
  const e = await ask(MAC2, 'RYT-CP-4'); assert.equal(e.allowed, true);
  ok('4. Otro equipo tiene sus propios intentos');

  // 5) Un enlace vencido no consume intentos.
  const f = await store.requestTempPaymentPassSSOT({ mac: 'AA:BB:CC:11:22:35', reference: 'RYT-CP-5', linkExpiresAt: new Date(Date.now() - 1000).toISOString() });
  assert.equal(f.allowed, false); assert.equal(f.status, 410);
  assert.equal(await store.getDoc('/wa_trials/' + encodeURIComponent('AA:BB:CC:11:22:35')), null);
  ok('5. Enlace de pago vencido: sin pase y sin gastar intento');

  // 6) El acceso dura lo mismo que el enlace de pago, y el router lo acepta aunque su reloj vaya atrasado.
  const MAC6 = 'AA:BB:CC:11:22:36', creada = Date.now();
  const g = await store.requestTempPaymentPassSSOT({ mac: MAC6, reference: 'RYT-CP-6', linkExpiresAt: new Date(creada + CHECKOUT_TTL_MS).toISOString() });
  assert.equal(g.allowed, true); assert.equal(Date.parse(g.expiresAt), creada + CHECKOUT_TTL_MS, 'el acceso termina cuando vence el enlace');
  const rsc = buildCheckoutUser({ code: g.tempCode, mac: MAC6, op_id: 'CHECKOUT_' + g.tempCode, expires_at: g.expiresAt }, 'https://ejemplo.test/ack');
  const tope = Number(rsc.match(/\$remaining > (\d+)\)/)[1]), limite = Number(rsc.match(/\$effLimit > (\d+)\)/)[1]);
  assert.equal(limite, 480, 'el router corta a los 8 minutos');
  assert.ok(tope >= CHECKOUT_TTL_MS / 1000 + 100, 'con el reloj 100 s atrasado el router ve 100 s más y no debe rechazarlo: ' + tope);
  ok('6. El acceso termina cuando vence el enlace (8 minutos) y un reloj atrasado del router no lo rechaza');

  console.log('OK test-cortesia-pago');
  process.exit(0);
})().catch((e) => { console.error('FALLO:', e.message, String(e.stack).split(String.fromCharCode(10)).slice(1, 5).join(' | ')); process.exit(1); });
