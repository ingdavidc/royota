'use strict';
// Pagar el consumo del restaurante: código, 2 intentos por celular, tope diario y acceso de 3 minutos en el router (Emulator).
//   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-consumo-restaurante.cjs"
const assert = require('node:assert/strict');
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido');
for (const k of ['FIREBASE_SERVICE_ACCOUNT', 'GEMINI_API_KEY', 'WHATSAPP_TOKEN', 'MIKROTIK_PASS']) process.env[k] = ' ';
delete process.env.MEAL_ACCESS_CODE; delete process.env.MEAL_ACCESS_DAILY_MAX;
const TOK = 'token-router-sync-32-chars-minimum-A';
Object.assign(process.env, {
  NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'demo-royota-lab', DB_PATH: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'royota-cr-')), 'f.db'),
  ADMIN_PASS: 'LabAdminPass!2026', JWT_SECRET: 'cr-jwt-secret-min-32-characters-long!!', MIKROTIK_SYNC_TOKEN: TOK, MIKROTIK_CLOUD_SYNC_ONLY: 'true', ENABLE_PAYMENT_ACCESS_PROBE: 'true',
});
const real = Date.now; let extra = 0; Date.now = () => real() + extra;
const ok = (m) => console.log('OK', m), M = (n) => 'AA:BB:CC:00:00:' + String(n).padStart(2, '0'), H = { headers: { 'X-Sync-Token': TOK } };

(async () => {
  const express = require('express'), { getDoc, setDoc } = require('../src/services/firestore-store'), { getBogotaDateStr } = require('../src/utils/helpers'), { buildCheckoutUser } = require('../src/services/mikrotik-payment-access');
  const app = express(); app.use(express.json()); for (const r of ['mikrotik', 'vouchers', 'settings']) app.use('/api/' + r, require('../src/routes/' + r));
  const srv = http.createServer(app); await new Promise((r) => srv.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${srv.address().port}/api`;
  const pide = async (mac, code = '4821') => { const r = await fetch(`${base}/vouchers/trial/meal`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mac, code }) }); return { status: r.status, ...(await r.json()) }; };
  const ack = (q) => fetch(`${base}/mikrotik/sync/ack?${q}`, H), publico = async () => (await (await fetch(`${base}/settings/public`)).json()).meal_access_active;
  let up = 6 * 3600; const sync = async () => { extra += 5000; up += 5; return (await fetch(`${base}/mikrotik/sync/vouchers.rsc?u=${[up / 3600, (up % 3600) / 60, up % 60].map((x) => String(Math.floor(x)).padStart(2, '0')).join(':')}`, H)).text(); };
  const entrega = async (mac) => { for (let i = 0; i < 6; i++) { const t = await sync(), m = new RegExp(`user add name="(P[A-Z0-9]{10})" password="\\1" mac-address="${mac}"`).exec(t); if (/paso de limpieza/.test(t)) await fetch(`${base}/mikrotik/sync/disk-step?n=78&r=0&f=204800&h=0&p=10`, H); if (m) { await ack(`q=CHECKOUT_${m[1]}&pc=${m[1]}`); return { code: m[1], t }; } } return null; };
  const listo = () => ack('payment_access=ready&pf=ligero-bloqueo'), hoy = () => getBogotaDateStr(new Date(Date.now()));
  try {
    await listo(); assert.equal(await publico(), false); assert.equal((await pide(M(1))).reason, 'MEAL_OFF');
    process.env.MEAL_ACCESS_CODE = 'abc'; assert.equal((await pide(M(1), 'abc')).reason, 'MEAL_OFF', 'un código mal escrito en Render no abre nada');
    process.env.MEAL_ACCESS_CODE = '4821'; assert.equal(await publico(), true);
    ok('1. Sin MEAL_ACCESS_CODE el servicio no existe y el portal trata esos números como una ficha');

    for (const c of ['', '1111', '48210', null, ['4821'], { a: 1 }]) assert.equal((await pide(M(1), c)).reason, 'MEAL_BAD_CODE', JSON.stringify(c));
    assert.equal((await pide('no-es-mac')).reason, 'MEAL_NO_WIFI'); assert.equal(await getDoc('/meal_access/' + encodeURIComponent(M(2))), null);
    await ack('payment_access=configuration'); assert.equal((await pide(M(2))).reason, 'WIFI_NOT_READY'); await listo(); assert.equal(await getDoc('/meal_access/' + encodeURIComponent(M(2))), null, 'sin filtro en el router no gasta intentos');
    ok('2. Rechaza códigos equivocados y no entrega nada si el router no tiene el bloqueo puesto');

    const a = await pide(M(2)); assert.deepEqual([a.status, a.pending, a.attemptsLeft], [202, true, 1]); assert.equal((await pide(M(2))).status, 202);
    const e = await entrega(M(2)); assert.ok(e, 'el router recibe el acceso'); assert.match(e.t, /profile="royota-checkout" limit-uptime=\[:totime \(\$effLimit \. "s"\)\]/); assert.match(e.t, /:if \(\$effLimit > 180\) do=\{ :set effLimit 180 \}/);
    const b = await pide(M(2)); assert.deepEqual([b.status, b.ok, b.code, b.seconds], [200, true, e.code, 180]);
    assert.equal((await getDoc('/meal_access/' + encodeURIComponent(M(2)))).attempts, 1, 'insistir no gasta otro intento'); assert.equal((await getDoc('/meal_days/' + hoy())).count, 1);
    const guion = (o) => buildCheckoutUser({ op_id: 'CHECKOUT_PABCDEFGHJK', code: 'PABCDEFGHJK', mac: M(9), expires_at: new Date(Date.now() + 200000).toISOString(), ...o }, 'https://x.co/ack', TOK);
    assert.match(guion({}), /\$effLimit > 300/, 'la compra en línea sigue con 5 minutos'); assert.match(guion({ limit_sec: 9999 }), /\$effLimit > 300/); assert.match(guion({ limit_sec: 'x' }), /\$effLimit > 300/);
    ok('3. Entrega un acceso de 3 minutos con el mismo filtro del pago; la compra en línea sigue en 5');

    extra += 245_000; await listo(); const c = await pide(M(2)); assert.deepEqual([c.status, c.attemptsLeft], [202, 0]); assert.notEqual((await entrega(M(2))).code, e.code);
    extra += 245_000; await listo(); const d = await pide(M(2)); assert.deepEqual([d.status, d.reason], [403, 'MEAL_LIMIT']); assert.equal((await pide(M(3))).status, 202, 'otro celular sí puede');
    assert.equal(await getDoc('/wa_trials/' + encodeURIComponent(M(2))), null, 'no gasta los intentos de la compra en línea');
    ok('4. Dos intentos por celular al día, aparte de los de la compra en línea');

    await setDoc('/wa_trials/' + encodeURIComponent(M(4)), { attempts: 1, last_date: hoy(), temp_code: 'PZZZZZZZZZZ', pending_deadline_at: new Date(Date.now() + 200000).toISOString() });
    assert.equal((await pide(M(4))).reason, 'PAYMENT_IN_PROGRESS');
    process.env.MEAL_ACCESS_DAILY_MAX = '6'; const antes = (await getDoc('/meal_days/' + hoy())).count; assert.equal(antes, 3);
    const juntos = await Promise.all([10, 11, 12, 13, 14].map((n) => pide(M(n)))); const dados = juntos.filter((x) => x.status === 202).length;
    assert.ok(dados <= 3 && juntos.every((x) => [202, 429, 503].includes(x.status)), JSON.stringify(juntos)); assert.equal((await getDoc('/meal_days/' + hoy())).count, antes + dados, 'la cuenta es exacta aunque pidan a la vez');
    for (let n = 20; n < 24; n++) await pide(M(n)); assert.equal((await getDoc('/meal_days/' + hoy())).count, 6); assert.equal((await pide(M(30))).reason, 'MEAL_DAILY_CAP');
    extra += 24 * 3600_000; await listo(); assert.equal((await pide(M(30))).status, 202); assert.equal((await pide(M(2))).status, 202, 'al otro día vuelve a tener sus intentos');
    ok('5. El tope diario se respeta aunque varios pidan a la vez, y al otro día empieza de nuevo');

    process.env.MEAL_ACCESS_CODE = '9999'; assert.equal((await pide(M(31))).reason, 'MEAL_BAD_CODE'); assert.equal((await pide(M(31), '9999')).status, 202);
    ok('6. Cambiar el código en Render deja sin efecto el anterior');

    const { changeMealCode, currentMealCode } = require('../src/services/meal-access');
    assert.equal(await changeMealCode({ code: '5830', by: 'vendedor' }), true); assert.equal((await pide(M(32), '9999')).reason, 'MEAL_BAD_CODE'); assert.notEqual((await pide(M(32), '5830')).reason, 'MEAL_BAD_CODE');
    const guardado = await getDoc('/meal_config/current'); assert.deepEqual([guardado.code, guardado.updated_by], ['5830', 'vendedor']);
    assert.equal(await changeMealCode({ code: '5831', by: 'vendedor' }), true, 'se puede cambiar de nuevo'); await assert.rejects(changeMealCode({ code: '12', by: 'x' }));
    const ruta = require.resolve('../src/services/meal-access'); delete require.cache[ruta]; const otro = require(ruta); assert.equal(await otro.currentMealCode(), '5831', 'sigue tras reiniciar el servidor');
    process.env.MEAL_ACCESS_CODE = '4700'; assert.equal(await currentMealCode(), '4700', 'si el dueño cambia el de Render, manda el de Render'); process.env.MEAL_ACCESS_CODE = ''; assert.equal((await pide(M(33), '5831')).reason, 'MEAL_OFF');
    ok('7. El vendedor cambia el código: el anterior deja de servir, se conserva tras un reinicio y Render sigue mandando');
  } finally { srv.close(); }
  console.log('PRUEBA COMPLETA: pagar el consumo del restaurante'); process.exit(0);
})().catch((e) => { console.error('FALLO', e); process.exit(1); });
