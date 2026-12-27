'use strict';
/**
 * Hasta dónde llegó cada intento de compra en línea. Va en `payment_steps`, aparte de la orden, para no interferir con la entrega de la ficha.
 * Cada paso se escribe una sola vez por orden y sin esperar respuesta: si falla, la compra sigue igual.
 */
const STEPS = ['tapped', 'requested', 'access', 'opened'];
const MAX_REFS = 500;

function createSteps({ write, paused = () => false }) {
  const seen = new Map(); // referencia -> pasos ya escritos en esta instancia
  /** La orden debe existir: quien llama ya la leyó. `reason` explica por qué no recibió el acceso. */
  function mark(order, step, reason = '') {
    if (!order?.reference || !(STEPS.includes(step) || step === 'denied') || paused()) return false;
    let done = seen.get(order.reference);
    if (!done) {
      if (seen.size >= MAX_REFS) seen.delete(seen.keys().next().value);
      seen.set(order.reference, done = new Set());
    }
    if (done.has(step)) return false;
    done.add(step);
    const data = { order_created_at: order.created_at, [step + '_at']: new Date().toISOString() };
    if (step === 'denied') data.denied_reason = /^[A-Z_]{1,40}$/.test(reason) ? reason : 'OTRO';
    Promise.resolve().then(() => write(order.reference, data)).catch((err) => { done.delete(step); console.warn('[PasosCompra]', err.code || err.message); });
    return true;
  }
  return { mark };
}

const REASONS = {
  WIFI_NOT_READY: 'el WiFi no estaba listo', PAY_AT_KIOSK: 'ya había usado sus intentos del día', PAYMENT_IN_PROGRESS: 'tenía otro pago en curso',
  CHECKOUT_LINK_EXPIRED: 'el enlace ya había vencido', LIMITE: 'había demasiados accesos a la vez',
};
/** Resultado en palabras, para el panel. */
function describe(order, steps, now = Date.now()) {
  const s = steps || {};
  if (order.status === 'APPROVED') return order.voucher_code ? 'Pagada y con ficha' : 'Pagada, pendiente de entregar la ficha';
  if (order.status !== 'PENDING') return 'Pago rechazado o cancelado';
  const deadline = Date.parse(order.checkout_expires_at || '');
  if (Number.isFinite(deadline) && deadline > now) return 'En curso';
  if (!order.client_mac) return 'Desde fuera del WiFi, sin pagar';
  if (s.opened_at) return 'Abrió la página de pago, pero no pagó';
  if (s.access_at) return 'Recibió el acceso, pero no llegó a la página de pago';
  if (s.denied_at) return 'No recibió el acceso: ' + (REASONS[s.denied_reason] || 'fallo al prepararlo');
  if (s.requested_at) return 'Pidió el acceso, pero no alcanzó a quedar listo';
  if (s.tapped_at) return 'Tocó «Pagar en línea», pero la solicitud no llegó al servidor';
  return 'Vio el plan; no hay registro de que tocara «Pagar en línea»';
}

let _steps = null;
function markStep(order, step, reason) {
  if (!_steps) {
    const store = require('./firestore-store'), client = require('./firestore-client');
    _steps = createSteps({
      write: (ref, data) => store.setDoc('/payment_steps/' + encodeURIComponent(ref), data, { merge: true }),
      paused: () => !client.hasServiceAccount() || client.isFirestoreBackgroundPaused(),
    });
  }
  try { return _steps.mark(order, step, reason); } catch (_) { return false; }
}

/** Intentos recientes, sin teléfono, equipo, código ni referencia. Como mucho 60 lecturas. */
async function recentAttempts(now = Date.now(), hours = 48) {
  const store = require('./firestore-store');
  const since = new Date(now - hours * 3600_000).toISOString();
  const recent = (collectionId, field) => store.runQuery({
    from: [{ collectionId }],
    where: { fieldFilter: { field: { fieldPath: field }, op: 'GREATER_THAN_OR_EQUAL', value: { stringValue: since } } },
    orderBy: [{ field: { fieldPath: field }, direction: 'DESCENDING' }],
    limit: 30,
  });
  const [orders, steps] = await Promise.all([recent('payment_orders', 'created_at'), recent('payment_steps', 'order_created_at')]);
  const byRef = new Map(steps.map((s) => [s._id, s]));
  return orders.map((o) => ({ created_at: o.created_at, plan: o.plan_name || '', amount: Number(o.amount) || 0, status: o.status, result: describe(o, byRef.get(o.reference), now) }));
}

module.exports = { createSteps, describe, markStep, recentAttempts };
