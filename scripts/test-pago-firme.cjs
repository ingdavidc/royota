'use strict';
/**
 * Un pago aprobado siempre termina en una ficha que existe, aunque la base falle a mitad de la entrega o el cliente cierre el portal.
 * Sin red ni emulador: la base se simula en memoria. Uso: node scripts/test-pago-firme.cjs
 */
const assert = require('node:assert/strict'), path = require('node:path');
process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:1'; process.env.FIRESTORE_TIMEOUT_MS = '300';
const ok = (m) => process.stdout.write('OK ' + m + '\n'); console.error = console.warn = console.log = () => {};
const raiz = path.join(__dirname, '..', 'src', 'services'), docs = new Map(); let n = 0, falla = null;
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s }), hora = () => new Date(1.7e12 + ++n * 1000).toISOString();
const doc = (k) => ({ name: 'x/documents/' + k, ...docs.get(k) }), pone = (k, f) => docs.set(k, { fields: { ...(docs.get(k)?.fields || {}), ...f }, updateTime: hora(), createTime: hora() });
global.fetch = async (url, o = {}) => {
  const u = decodeURIComponent(String(url)), m = o.method || 'GET';
  if (falla === 'cuelga') return new Promise((_, no) => o.signal && o.signal.addEventListener('abort', () => no(o.signal.reason)));
  if (u.includes(':runQuery')) {
    if (falla && o.body.includes('pool_type')) return J({}, falla);
    const quiere = [...o.body.matchAll(/"fieldPath":"(\w+)"\},"op":"EQUAL","value":(\{[^}]+\})/g)];
    const l = [...docs.keys()].filter((k) => k.startsWith('vouchers/') && quiere.every(([, c, v]) => JSON.stringify(docs.get(k).fields[c]) === v));
    return J(l.length ? l.map((k) => ({ document: doc(k) })) : [{ readTime: hora() }]);
  }
  if (u.includes(':commit')) { const w = JSON.parse(o.body).writes; if (falla === 'commit') return J({}, 503); for (const x of w) pone(x.update.name.split('/documents/')[1], x.update.fields); return J({ writeResults: w.map((x) => ({ updateTime: docs.get(x.update.name.split('/documents/')[1]).updateTime })) }); }
  let k = u.split('/documents/')[1].split('?')[0]; const id = new URL(url).searchParams.get('documentId'); if (id) k += '/' + id;
  if (m === 'GET') return docs.has(k) ? J(doc(k)) : J({}, 404);
  if (id && docs.has(k)) return J({}, 409);
  pone(k, JSON.parse(o.body).fields); return J(doc(k));
};
const store = require(raiz + '/firestore-store'), { deliverVoucherIdempotently, LEASE_TTL_MS } = require(raiz + '/payment-delivery-ssot'), { createPaymentReconciler } = require(raiz + '/payment-reconciler');
const real = Date.now; let salto = 0; Date.now = () => real() + salto;
const entrega = (r) => deliverVoucherIdempotently({ reference: 'R' + r, transactionId: 'T' + r, mode: 'production', amountCents: 500000, plan: { id: 'p5', name: '5 Horas', price: 5000, duration: '5h' }, senderPhone: '', paymentMethod: 'wompi_nequi', store });
setInterval(() => {}, 1000); // el corte por tiempo no mantiene vivo el proceso
let completa = false; process.on('exit', (c) => { if (!c && !completa) process.exitCode = 1; });
(async () => {
  let i = 0;
  for (const f of [503, 429, 500, 'commit']) {
    i += 1; pone('vouchers/WSP-REAL' + i, { code: { stringValue: 'WSP-REAL' + i }, plan_id: { stringValue: 'p5' }, status: { stringValue: 'available' }, pool_type: { stringValue: 'bot_pool' }, mikrotik_synced: { booleanValue: true } });
    falla = f; await assert.rejects(entrega(i), undefined, 'con la base fallando no se da por entregada');
    assert.equal(docs.get('payment_deliveries/R' + i).fields.status.stringValue, 'RESERVING');
    falla = null; salto += LEASE_TTL_MS + 1000; const r = await entrega(i);
    assert.equal(r.status, 'APPROVED'); assert.equal(docs.get('vouchers/' + r.voucher_code).fields.status.stringValue, 'sold'); assert.ok(docs.has('sales/SALE_T' + i));
    assert.equal((await entrega(i)).voucher_code, r.voucher_code, 'repetir no entrega otra');
  }
  ok('1. Si la base falla al reservar la ficha, el pago no se da por entregado y al reintentar sale una ficha real, una sola vez');

  falla = 'cuelga'; const t = real(); await assert.rejects(store.getDoc('/vouchers/WSP-REAL1')); assert.ok(real() - t < 3000); falla = null;
  ok('2. Una conexión colgada con la base se corta sola');

  const T0 = 1.8e12, orden = (reference, min, x = {}) => ({ reference, status: 'PENDING', wompi_mode: 'production', link_id: 'l' + reference, created_at: new Date(T0 - min * 60000).toISOString(), ...x });
  let lista = [orden('pagada', 20), orden('reciente', 2), orden('sinpagar', 30), orden('prueba', 30, { wompi_mode: 'sandbox' }), orden('lista', 30, { status: 'APPROVED' })], caida = false, tope = false; const consultas = [], entregas = [], desde = [];
  const c = createPaymentReconciler({ paused: () => tope, listOrders: async (iso) => { desde.push(iso); if (caida) throw new Error('sin base'); return lista; },
    findTransaction: async (o) => { consultas.push(o.reference); return ['pagada', 'reciente'].includes(o.reference) ? { status: 'APPROVED' } : null; },
    deliver: async (o) => { if (caida === 'entrega') throw new Error('sin base'); entregas.push(o.reference); return { status: 'APPROVED' }; } });
  tope = true; assert.equal(await c.run(T0), 0); assert.equal(desde.length, 0, 'con la cuota agotada no lee'); tope = false;
  caida = true; await assert.rejects(c.run(T0)); caida = false;
  assert.equal(await c.run(T0), 1); assert.deepEqual(entregas, ['pagada']); assert.deepEqual(consultas, ['pagada', 'sinpagar']); assert.equal(desde[1], desde[0], 'tras un fallo vuelve a leer desde el mismo punto');
  lista = []; assert.equal(await c.run(T0 + 600000), 1); assert.deepEqual(entregas, ['pagada', 'reciente']); assert.ok(Date.parse(desde[2]) >= T0 - 600000, 'después solo lee lo reciente');
  await c.run(T0 + 27 * 3600000); assert.equal(c.size(), 0, 'las que nunca se pagaron se olvidan');
  ok('3. El servidor entrega solo los pagos aprobados que nadie está mirando, sin repetir ni leer de más');
  completa = true; ok('test-pago-firme'); process.exit(0);
})().catch((e) => { process.stdout.write('FALLO ' + (e.stack || e) + '\n'); process.exit(1); });
