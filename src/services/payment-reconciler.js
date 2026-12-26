'use strict';
/**
 * Pagos en línea que nadie está mirando: si el cliente cerró el portal y el aviso de Wompi no se pudo procesar (por ejemplo, con la base
 * sin responder), el servidor consulta él mismo a Wompi y entrega la ficha. La entrega es la misma del aviso, así que nunca se repite.
 * Lecturas: al arrancar, las órdenes de las últimas 26 horas; después, cada 10 minutos, solo las recientes.
 */
const RUN_MS = 10 * 60_000;
const WINDOW_MS = 26 * 3600_000;
const MIN_AGE_MS = 6 * 60_000; // antes de eso, el portal del cliente la sigue consultando
const FRESH_MS = 3600_000;     // la primera hora se consulta en cada vuelta; después, una vez por hora
const OVERLAP_MS = 10 * 60_000;

function createPaymentReconciler({ listOrders, findTransaction, deliver, paused = () => false }) {
  const pending = new Map(); // referencia -> { order, next }
  let since = 0, running = false;

  async function run(now = Date.now()) {
    if (running || paused()) return 0;
    running = true;
    let settled = 0;
    try {
      const orders = await listOrders(new Date(since || now - WINDOW_MS).toISOString());
      since = now - OVERLAP_MS;
      for (const order of orders) {
        if (order.status === 'PENDING' && order.wompi_mode === 'production' && order.link_id && !pending.has(order.reference)) pending.set(order.reference, { order, next: 0 });
      }
      for (const [reference, item] of pending) {
        const age = now - Date.parse(item.order.created_at);
        if (!(age < WINDOW_MS)) { pending.delete(reference); continue; }
        if (age < MIN_AGE_MS || now < item.next) continue;
        item.next = age < FRESH_MS ? 0 : now + FRESH_MS;
        try {
          const tx = await findTransaction(item.order);
          if (!tx || !tx.status || tx.status === 'PENDING') continue;
          const result = await deliver(item.order, tx);
          if (result && result.status !== 'PENDING') { pending.delete(reference); settled += 1; }
        } catch (err) {
          item.next = 0; // se reintenta en la próxima vuelta
          console.warn('[Conciliador] Pago por entregar, se reintentará:', err.message);
        }
      }
    } finally {
      running = false;
    }
    return settled;
  }
  return { run, size: () => pending.size };
}

function startPaymentReconciler() {
  const { hasServiceAccount, isFirestoreQuotaBackoffActive } = require('./firestore-client');
  if (!hasServiceAccount()) return;
  const { runQuery } = require('./firestore-store');
  const wompi = require('./wompi-service');
  const reconciler = createPaymentReconciler({
    listOrders: (iso) => runQuery({
      from: [{ collectionId: 'payment_orders' }],
      where: { fieldFilter: { field: { fieldPath: 'created_at' }, op: 'GREATER_THAN_OR_EQUAL', value: { stringValue: iso } } },
      limit: 300,
    }),
    findTransaction: (order) => wompi.reconcilePendingOrderFromWompi(order),
    deliver: (order, tx) => require('../routes/payments').processWompiTransactionUpdate(order, tx),
    paused: isFirestoreQuotaBackoffActive,
  });
  const go = () => reconciler.run().then((n) => { if (n) console.log(`[Conciliador] ${n} orden(es) de pago resueltas.`); }, (err) => console.warn('[Conciliador]', err.message));
  setTimeout(go, 90_000).unref();
  setInterval(go, RUN_MS).unref();
}

module.exports = { createPaymentReconciler, startPaymentReconciler };
