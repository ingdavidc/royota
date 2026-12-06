'use strict';
/**
 * Cierre Fase A: ACK recuperado desde SQLite con identificadores persistentes, reconstrucción con una sola
 * promesa y recuperación de tablas parcialmente pobladas, y mensaje de compra suspendida del bot.
 *   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-fase-a-cierre.cjs"
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido');
for (const k of ['FIREBASE_SERVICE_ACCOUNT', 'GEMINI_API_KEY', 'WHATSAPP_TOKEN', 'WOMPI_PRIVATE_KEY', 'MIKROTIK_PASS']) process.env[k] = ' ';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'royota-cierre-'));
Object.assign(process.env, {
  NODE_ENV: 'test', FIREBASE_PROJECT_ID: 'demo-royota-lab', DB_PATH: path.join(tmp, 'fichas.db'),
  ADMIN_USER: 'admin', ADMIN_PASS: 'Cierre!2026', JWT_SECRET: 'cierre-jwt-secret-min-32-characters-long',
  MIKROTIK_SYNC_TOKEN: 'cierre-sync-token-32-chars-minimum', MIKROTIK_CLOUD_SYNC_ONLY: 'true',
  ENABLE_ROUTER_INFRA_CHANGES: 'false', ENABLE_LIVE_WOMPI_PAYMENTS: 'false', ALLOW_DESTRUCTIVE_RESET: 'false',
});

const express = require('express');

(async () => {
  let voucherLists = 0;
  const origFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    assert.ok(/^http:\/\/(127\.0\.0\.1|localhost)/.test(u), 'petición fuera del laboratorio');
    if ((!opts.method || opts.method === 'GET') && /\/documents\/vouchers\?/.test(u)) voucherLists += 1;
    return origFetch(url, opts);
  };

  const db = require('../src/database').getDb();
  const store = require('../src/services/firestore-store');

  // Datos ficticios con la forma de producción: planes y lotes con identificador de texto.
  const P = '65LabPlanAAAAAAAAAAA';
  await store.setDoc(`/plans/${P}`, { name: 'Plan Cierre', duration: '1d', price: 8000, speed_limit: '2M/3M', profile_name: 'perfil-1d', is_active: 1 });
  await store.setDoc('/voucher_batches/JKlabBatch0000000000', { batch_id: 'JKlabBatch0000000000', plan_id: P, quantity: 2 });
  for (const code of ['HAVE00001', 'MISS00002']) {
    await store.setDoc(`/vouchers/${code}`, { code, plan_id: P, batch_id: 'JKlabBatch0000000000', status: 'available', mikrotik_synced: true });
  }
  await store.setDoc('/vouchers/HUERF0003', { code: 'HUERF0003', plan_id: 'plan-borrado', status: 'available', mikrotik_synced: false });
  await store.setDoc('/sales/SALE_X', { voucher_code: 'MISS00002', plan_id: P, amount: 8000, created_at: '2026-12-01T10:00:00Z' });
  for (const mac of ['AA:BB:CC:00:00:01', 'AA:BB:CC:00:00:02']) await store.setDoc(`/ip_bindings/${mac}`, { mac_address: mac, type: 'bypassed', is_active: 1 });
  for (const mac of ['AA:BB:CC:00:00:03', 'AA:BB:CC:00:00:04']) await store.setDoc(`/pending_removals/${mac}`, { mac_address: mac, created_at: '2026-12-01T10:00:00Z' });
  await store.setDoc('/admin_audit_log/a1', { admin_user: 'admin', action: 'uno', created_at: '2026-12-01T10:00:00Z' });
  await store.setDoc('/admin_audit_log/a2', { admin_user: 'admin', action: 'dos', created_at: '2026-12-01T11:00:00Z' });

  // Tablas parcialmente pobladas antes de reconstruir.
  db.prepare("INSERT INTO vouchers (code, plan_id, status, mikrotik_synced) VALUES ('HAVE00001', 1, 'sold', 1)").run();
  db.prepare("INSERT INTO ip_bindings (mac_address, comment, mikrotik_synced) VALUES ('AA:BB:CC:00:00:01', 'local', 1)").run();
  db.prepare("INSERT INTO pending_removals (mac_address, created_at) VALUES ('AA:BB:CC:00:00:03', '2026-12-01T10:00:00Z')").run();
  db.prepare("INSERT INTO admin_audit_log (admin_user, action, target, created_at) VALUES ('admin', 'uno', '', '2026-12-01T10:00:00Z')").run();

  const [a, b, c] = await Promise.all([store.ensureSqliteRebuilt(db), store.ensureSqliteRebuilt(db), store.ensureSqliteRebuilt(db)]);
  assert.equal(a.rebuilt, true, a.error);
  assert.ok(a === b && b === c, 'las llamadas simultáneas comparten una sola reconstrucción');
  assert.equal(voucherLists, 1);
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  assert.ok(!serverSrc.includes('rebuildSqliteCacheFromFirestore') && serverSrc.includes('ensureSqliteRebuilt(db)'), 'el arranque usa la misma promesa');
  console.log('OK 1. Una única reconstrucción compartida por el arranque y la barrera /api');

  const count = (t) => db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c;
  const snapshot = () => ['vouchers', 'sales', 'ip_bindings', 'pending_removals', 'admin_audit_log', 'plans'].map(count);
  assert.deepEqual(snapshot().slice(0, 5), [3, 1, 2, 2, 2]);
  assert.equal(db.prepare("SELECT status FROM vouchers WHERE code = 'HAVE00001'").get().status, 'sold', 'no pisa filas locales');
  const planOf = (code) => db.prepare('SELECT p.* FROM vouchers v JOIN plans p ON p.id = v.plan_id WHERE v.code = ?').get(code);
  assert.equal(planOf('MISS00002').name, 'Plan Cierre');
  assert.equal(planOf('HUERF0003').profile_name, 'default');
  const before = snapshot();
  assert.equal((await store.rebuildSqliteCacheFromFirestore(db)).rebuilt, true);
  assert.deepEqual(snapshot(), before, 'repetir no duplica');
  console.log('OK 2. Tablas parciales completadas, planes con id de texto resueltos, sin duplicados');

  // Lote creado y recuperado desde SQLite (Firestore no devuelve el lote), con los id numéricos cambiados.
  db.prepare("UPDATE vouchers SET mikrotik_synced = 0 WHERE code = 'MISS00002'").run();
  db.prepare("UPDATE ip_bindings SET mikrotik_synced = 0 WHERE mac_address = 'AA:BB:CC:00:00:02'").run();
  db.prepare("DELETE FROM pending_removals WHERE mac_address = 'AA:BB:CC:00:00:04'").run();
  const app = express();
  app.use('/api/mikrotik', require('../src/routes/mikrotik'));
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}/api/mikrotik/sync`;
  const token = `token=${process.env.MIKROTIK_SYNC_TOKEN}`;
  const rsc = await (await fetch(`${base}/vouchers.rsc?${token}`)).text();
  const batch = rsc.match(/batch=([a-f0-9]{16})/)[1];
  assert.ok(rsc.includes('MISS00002') && rsc.includes('AA:BB:CC:00:00:02') && rsc.includes('AA:BB:CC:00:00:03'));
  assert.ok(!rsc.includes('HUERF0003'), 'sin plan identificado no se aprovisiona');
  const local = db.prepare('SELECT * FROM pending_sync_batches WHERE batch_id = ?').get(batch);
  assert.ok(local.voucher_id_codes.includes(':MISS00002') && local.binding_macs.includes(':AA:BB:CC:00:00:02') && local.removal_macs.includes(':AA:BB:CC:00:00:03'));
  await store.deleteDoc(`/sync_batches/${batch}`);

  const idOf = (t, col, v) => db.prepare(`SELECT id FROM ${t} WHERE ${col} = ?`).get(v).id;
  const vId = idOf('vouchers', 'code', 'MISS00002');
  const bId = idOf('ip_bindings', 'mac_address', 'AA:BB:CC:00:00:02');
  const rId = idOf('pending_removals', 'mac_address', 'AA:BB:CC:00:00:03');
  // Reasigna los id: los del lote pasan a pertenecer a otras filas.
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare('UPDATE vouchers SET id = id + 1000 WHERE id = ?').run(vId);
  db.prepare("INSERT INTO vouchers (id, code, plan_id, mikrotik_synced) VALUES (?, 'INTRUSO01', 1, 0)").run(vId);
  db.prepare('UPDATE ip_bindings SET id = id + 1000 WHERE id = ?').run(bId);
  db.prepare("INSERT INTO ip_bindings (id, mac_address, comment, mikrotik_synced) VALUES (?, 'AA:BB:CC:00:00:99', 'intruso', 0)").run(bId);
  db.prepare('UPDATE pending_removals SET id = id + 1000 WHERE id = ?').run(rId);
  db.prepare("INSERT INTO pending_removals (id, mac_address) VALUES (?, 'AA:BB:CC:00:00:98')").run(rId);
  db.exec('PRAGMA foreign_keys = ON');

  const ack = await fetch(`${base}/ack?${token}&batch=${batch}&v=${vId},&b=${bId},&r=${rId},`);
  assert.equal(ack.status, 200);
  const flag = (t, col, v) => db.prepare(`SELECT mikrotik_synced AS s FROM ${t} WHERE ${col} = ?`).get(v).s;
  assert.deepEqual([flag('vouchers', 'code', 'MISS00002'), flag('vouchers', 'code', 'INTRUSO01')], [1, 0]);
  assert.deepEqual([flag('ip_bindings', 'mac_address', 'AA:BB:CC:00:00:02'), flag('ip_bindings', 'mac_address', 'AA:BB:CC:00:00:99')], [1, 0]);
  assert.deepEqual(db.prepare('SELECT mac_address AS m FROM pending_removals ORDER BY m').all().map((r) => r.m), ['AA:BB:CC:00:00:98']);
  // Sin lote que los identifique, los id numéricos no confirman nada.
  assert.equal((await fetch(`${base}/ack?${token}&v=${vId},&b=${bId},&r=${rId},`)).status, 200);
  assert.deepEqual([flag('vouchers', 'code', 'INTRUSO01'), flag('ip_bindings', 'mac_address', 'AA:BB:CC:00:00:99'), count('pending_removals')], [0, 0, 1]);
  console.log('OK 3. ACK recuperado desde SQLite confirma por código y MAC aunque cambien los id');

  const { getWifiReply } = require('../src/services/whatsapp-support');
  const reply = await getWifiReply({ id: 'm1', key: 'k1', jid: 'x@s.whatsapp.net', phone: '', text: 'como pago en linea', name: 'Lab', getFacts: async () => ({ kiosks: [], plans: [], onlinePaymentAvailable: false }) });
  assert.ok(reply.startsWith('Temporalmente, puedes adquirir tus fichas de internet en las casetas autorizadas del balneario.'), reply);
  assert.ok(!/Puedes comprar en l|5\.000/.test(reply), reply);
  console.log('OK 4. Respuesta del bot:', reply);
  srv.close();
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
