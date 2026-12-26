'use strict';
/**
 * Las fichas vendidas mientras Firestore no responde (cuota gratuita agotada) se registran después, una sola vez y con su hora real:
 *   1) Traspaso: al publicar, el servidor nuevo recibe del que está atendiendo las fichas que solo él conoce.
 *   2) El servidor nuevo registra solo las suyas cuando la base vuelve y avisa por WhatsApp.
 *   3) Sin otro servidor, o con uno que no contesta, arranca igual.
 * SERVIDOR_ANTERIOR=<carpeta> usa otra copia del código como servidor que está atendiendo.
 *   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-ventas-sin-base.cjs"
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), http = require('node:http'), net = require('node:net'), os = require('node:os'), path = require('node:path');
const EMU = process.env.FIRESTORE_EMULATOR_HOST;
assert.ok(EMU, 'FIRESTORE_EMULATOR_HOST requerido');
for (const k of ['FIREBASE_SERVICE_ACCOUNT', 'GEMINI_API_KEY', 'WHATSAPP_TOKEN', 'MIKROTIK_PASS']) process.env[k] = ' ';
delete process.env.RENDER; delete process.env.RENDER_EXTERNAL_URL;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'royota-sinbase-'));
Object.assign(process.env, {
  NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'demo-royota-lab', DB_PATH: path.join(tmp, 'prueba.db'), ADMIN_PASS: 'LabAdminPass!2026',
  JWT_SECRET: 'sinbase-jwt-secret-min-32-characters-x', MIKROTIK_SYNC_TOKEN: 'token-router-sync-32-chars-minimum-A', MIKROTIK_CLOUD_SYNC_ONLY: 'true',
  WHATSAPP_ENABLED: 'false', ALERT_ENABLED: 'false',
});
const espera = (ms) => new Promise((r) => setTimeout(r, ms));
const libre = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

// Firestore detrás de una puerta que se puede cerrar con el mismo 429 de la cuota agotada.
let agotada = false;
const puerta = http.createServer((q, r) => {
  if (agotada) { q.resume(); r.writeHead(429, { 'Content-Type': 'application/json' }); return r.end('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded."}}'); }
  const [host, port] = EMU.split(':');
  q.pipe(http.request({ host, port, path: q.url, method: q.method, headers: q.headers }, (x) => { r.writeHead(x.statusCode, x.headers); x.pipe(r); }));
});

const hijos = [];
async function servidor(raiz, extra = {}) {
  const port = await libre(), dir = fs.mkdtempSync(path.join(tmp, 's-')), t0 = Date.now(); let salida = '';
  const h = spawn(process.execPath, [path.join(raiz, 'src/server.js')], { cwd: dir, env: { ...process.env, PORT: String(port), DB_PATH: path.join(dir, 'f.db'), ...extra } });
  hijos.push(h); for (const s of [h.stdout, h.stderr]) s.on('data', (d) => { salida += d; });
  const base = `http://127.0.0.1:${port}`;
  for (;;) { try { if ((await fetch(`${base}/api/health`)).ok) break; } catch (_) { /* arrancando */ } if (Date.now() - t0 > 40_000) throw new Error('no arrancó: ' + salida.slice(-600)); await espera(100); }
  return { base, listoEn: Date.now() - t0, salida: () => salida, cierra: () => h.kill() };
}
const activa = async (s, code) => { const r = await fetch(`${s.base}/api/vouchers/activate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, mac: '02:00:00:00:00:' + code.slice(-2) }) }); return { status: r.status, ...(await r.json()) }; };

(async () => {
  await new Promise((r) => puerta.listen(0, '127.0.0.1', r));
  process.env.FIRESTORE_EMULATOR_HOST = `127.0.0.1:${puerta.address().port}`;
  const store = require('../src/services/firestore-store'), client = require('../src/services/firestore-client'), sinBase = require('../src/services/offline-sales');
  const ficha = (c) => store.getDoc('/vouchers/' + c), ventas = async (c) => (await store.listCollection('sales')).filter((v) => v.voucher_code === c);
  await store.setDoc('/plans/p1', { name: '1 Hora', duration: '1h', price: 2000, speed_limit: '2M/3M', profile_name: '1-hora', is_active: 1 });
  await store.setDoc('/plans/p2', { name: 'Todo el Día', duration: '24h', price: 7000, speed_limit: '2M/3M', profile_name: 'dia', is_active: 1 });
  const crea = (code, extra) => store.setDoc('/vouchers/' + code, { code, plan_id: 'p1', plan_name: '1 Hora', duration: '1h', price: 2000, speed_limit: '2M/3M', status: 'available', mikrotik_synced: true, created_at: '2026-12-20T15:00:00.000Z', ...extra });
  for (const c of ['LIBRE011', 'EFEC0021', 'ANULA041', 'LUEGO051', 'BORRA061', 'NUEVA071', 'NUEVA091']) await crea(c);
  await crea('EFEC0022', { plan_id: 'p2', plan_name: 'Todo el Día', duration: '24h', price: 7000 });
  await crea('PAGA0031', { status: 'sold', is_sold: true, sold_at: '2026-12-25T20:00:00.000Z' }); await crea('PAGA0081', { status: 'sold', is_sold: true, sold_at: '2026-12-25T20:00:00.000Z' });
  await crea('VIEJA101', { status: 'expired', activated_at: '2026-12-01T15:00:00.000Z', expires_at: '2026-12-01T16:00:00.000Z' });

  // 1. El servidor que atiende se queda sin base y sigue vendiendo.
  const viejo = await servidor(process.env.SERVIDOR_ANTERIOR || path.join(__dirname, '..'));
  assert.equal((await fetch(`${viejo.base}/api/plans`)).status, 200); agotada = true;
  const hora = {};
  for (const c of ['EFEC0021', 'EFEC0022', 'PAGA0031', 'ANULA041', 'LUEGO051', 'BORRA061']) { const r = await activa(viejo, c); assert.equal(r.status, 200, c + ' ' + r.error); hora[c] = r.expires_at; }
  agotada = false; client.resetFirestoreQuotaBackoff();
  assert.equal((await ficha('EFEC0021')).status, 'available', 'Firestore no se enteró'); assert.equal((await ventas('EFEC0021')).length, 0);
  // Mientras tanto, desde el panel se anula una, se borra otra y una tercera se registra normal.
  await store.setDoc('/vouchers/ANULA041', { status: 'revoked' }); await store.deleteDoc('/vouchers/BORRA061');
  await store.setDoc('/vouchers/LUEGO051', { status: 'active', activated_at: '2026-12-26T01:00:00.000Z' }); await store.createDoc('sales', { voucher_code: 'LUEGO051', amount: 2000 });

  const nuevo = await servidor(path.join(__dirname, '..'), { RENDER_EXTERNAL_URL: viejo.base });
  for (let i = 0; i < 100 && (await ventas('EFEC0022')).length === 0; i++) await espera(100);
  viejo.cierra();
  const f = await ficha('EFEC0021'), [v, ...mas] = await ventas('EFEC0021');
  assert.equal(f.status, 'active'); assert.equal(f.expires_at, hora.EFEC0021); assert.ok(f.is_sold && f.sold_at === f.activated_at && f.mikrotik_synced === true && f.created_at === '2026-12-20T15:00:00.000Z');
  assert.equal(mas.length, 0); assert.equal(v.amount, 2000); assert.equal(v.created_at, f.activated_at); assert.equal(v.plan_name, '1 Hora'); assert.equal(v.payment_method, 'activacion_portal');
  assert.equal(v.date, require('../src/utils/helpers').getBogotaDateStr(new Date(f.activated_at)));
  assert.equal((await ventas('EFEC0022'))[0].amount, 7000);
  assert.equal((await ficha('PAGA0031')).status, 'active'); assert.equal((await ventas('PAGA0031')).length, 0, 'la pagada en línea ya tenía su venta');
  assert.equal((await ficha('ANULA041')).status, 'revoked'); assert.equal((await ventas('ANULA041')).length, 0);
  assert.equal((await ficha('LUEGO051')).activated_at, '2026-12-26T01:00:00.000Z'); assert.equal((await ventas('LUEGO051')).length, 1);
  assert.equal(await ficha('BORRA061'), null, 'una ficha borrada no vuelve'); assert.equal((await ficha('LIBRE011')).status, 'available'); assert.equal((await ficha('VIEJA101')).status, 'expired');
  assert.equal((await activa(nuevo, 'EFEC0021')).reused, true, 'el cliente sigue con su misma ficha y su mismo tiempo');
  console.log(`OK 1. Traspaso: las fichas vendidas sin base quedaron registradas una vez y con su hora; el servidor nuevo abrió en ${nuevo.listoEn} ms`);

  // 2. El servidor nuevo se queda sin base y la recupera (aquí se usa el mismo programa sin esperar los 2 minutos entre vueltas).
  nuevo.cierra(); const db = require('../src/database').getDb(); assert.notEqual((await store.ensureSqliteRebuilt(db)).rebuilt, false);
  const enviados = [], aviso = { send: async (t) => { enviados.push(t); }, connected: () => true, now: new Date('2026-12-26T15:00:00Z') };
  assert.equal(await sinBase.tick(db, aviso), 'nada'); agotada = true;
  for (const c of ['NUEVA071', 'PAGA0081', 'NUEVA091']) assert.equal((await store.activateVoucherSSOT({ code: c, mac: '02:00:00:00:00:71', db })).ok, true);
  assert.equal(sinBase.pending(db).length, 3); assert.equal(await sinBase.tick(db, aviso), 'nada', 'un 429 aislado no avisa');
  const reloj = Date.now; Date.now = () => reloj() + 6 * 60_000; await assert.rejects(store.getDoc('/plans/p1')); Date.now = reloj; // seis minutos después sigue sin responder
  assert.equal(client.getFirestoreQuotaLevel(), 2); assert.equal(await sinBase.tick(db, { ...aviso, connected: () => false }), 'espera-whatsapp');
  assert.equal(await sinBase.tick(db, aviso), 'pausa'); assert.equal(await sinBase.tick(db, aviso), 'nada', 'un solo aviso'); assert.match(enviados[0], /BASE DE DATOS EN PAUSA[\s\S]*fichas en efectivo siguen/);
  assert.equal(sinBase.pending(db).length, 3, 'nada se pierde mientras tanto');
  agotada = false; client.resetFirestoreQuotaBackoff();
  assert.equal(await sinBase.tick(db, { ...aviso, now: new Date('2026-12-26T08:10:00Z') }), 'espera-la-manana'); assert.equal(sinBase.pending(db).length, 0);
  for (const [c, n] of [['NUEVA071', 1], ['NUEVA091', 1], ['PAGA0081', 0]]) { assert.equal((await ficha(c)).status, 'active'); assert.equal((await ventas(c)).length, n); }
  assert.equal((await ficha('NUEVA071')).mac_address, '02:00:00:00:00:71');
  assert.equal(await sinBase.tick(db, aviso), 'vuelta'); assert.match(enviados[1], /\*2\* ventas hechas durante la pausa, por \*\$4\.000\*[\s\S]*compra en línea ya está/); assert.equal(await sinBase.tick(db, aviso), 'nada'); assert.equal(enviados.length, 2);
  console.log('OK 2. Al volver la base, el servidor registra solo lo pendiente y avisa una vez al detenerse y una al volver');

  // 3. Sin nadie que conteste, arranca igual; con otra clave, no recibe nada.
  const mudo = http.createServer(() => {}); await new Promise((r) => mudo.listen(0, '127.0.0.1', r)); let fallas = 2;
  const tropieza = http.createServer((q, r) => { if (fallas-- > 0) { r.writeHead(502); return r.end(); } r.end(JSON.stringify({ pages: 1, vouchers: [{ code: 'X1', activated_at: 'a' }, { code: 'X2', activated_at: null }] })); }); await new Promise((r) => tropieza.listen(0, '127.0.0.1', r));
  assert.deepEqual((await sinBase.fetchUsedFromRunning(`http://127.0.0.1:${tropieza.address().port}`)).map((x) => x.code), ['X1'], 'reintenta si el otro servidor tropieza');
  const [solo, colgado] = await Promise.all([servidor(path.join(__dirname, '..'), { RENDER_EXTERNAL_URL: `http://127.0.0.1:${await libre()}` }), servidor(path.join(__dirname, '..'), { RENDER_EXTERNAL_URL: `http://127.0.0.1:${mudo.address().port}` })]);
  assert.ok(solo.listoEn < 16_000 && colgado.listoEn < 16_000, `${solo.listoEn} ${colgado.listoEn}`); for (const s of [solo, colgado]) assert.equal((await fetch(`${s.base}/api/plans`)).status, 200);
  const ajeno = await servidor(path.join(__dirname, '..'), { RENDER_EXTERNAL_URL: solo.base, JWT_SECRET: 'otra-clave-distinta-de-32-caracteres-xx' }); assert.match(ajeno.salida(), /traspaso incompleto: HTTP 401/); assert.equal((await fetch(`${ajeno.base}/api/plans`)).status, 200);
  const raro = http.createServer((q, r) => r.end(JSON.stringify({ pages: 1, vouchers: { a: 1 } }))); await new Promise((r) => raro.listen(0, '127.0.0.1', r));
  const firme = await servidor(path.join(__dirname, '..'), { RENDER_EXTERNAL_URL: `http://127.0.0.1:${raro.address().port}` }); assert.equal((await fetch(`${firme.base}/api/plans`)).status, 200, 'una respuesta inesperada no impide abrir');
  console.log(`OK 3. Sin servidor anterior abre en ${solo.listoEn} ms; con uno que no contesta, en ${colgado.listoEn} ms`);
  for (const h of hijos) h.kill(); process.exit(0);
})().catch((e) => { for (const h of hijos) h.kill(); console.error(e); process.exit(1); });
