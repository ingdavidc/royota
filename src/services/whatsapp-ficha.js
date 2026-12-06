/**
 * Entrega de la ficha comprada por Wompi también por WhatsApp (opcional y con consentimiento) y recuperación
 * de una ficha comprada. El pago SOLO lo confirma Wompi: aquí nunca se aprueba nada, solo se lee una orden ya APPROVED.
 *
 * Cola: reutiliza `whatsapp_outbox` (la envía el bot con reintentos limitados). El documento tiene id determinista
 * `ficha_<referencia>`: un segundo intento para la misma orden no crea otro mensaje.
 */
'use strict';

const wompiService = require('./wompi-service');
const { createDoc, getDoc, getPlansLive, runQuery } = require('./firestore-store');

const PORTAL = 'https://royota.dctelematica.com/';
const RECOVERY_WINDOW_MS = 7 * 24 * 3600 * 1000;
const REFERENCE = /^RYT-[A-Za-z0-9_-]{3,60}$/;

/** Celular colombiano → '57' + 10 dígitos. Devuelve null si no es válido. */
function normalizeCoPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (/^3\d{9}$/.test(digits)) return `57${digits}`;
  if (/^573\d{9}$/.test(digits)) return digits;
  return null;
}

function sameNumber(a, b) {
  const x = String(a || '').replace(/\D/g, '').slice(-10);
  const y = String(b || '').replace(/\D/g, '').slice(-10);
  return x.length === 10 && x === y;
}

function describeDuration(duration) {
  const m = /^(\d+)([mhd])$/.exec(String(duration || ''));
  if (!m) return String(duration || '');
  const n = Number(m[1]);
  const unit = { m: ['minuto', 'minutos'], h: ['hora', 'horas'], d: ['día', 'días'] }[m[2]];
  return `${n} ${n === 1 ? unit[0] : unit[1]}`;
}

function money(value) {
  return `$${Number(value || 0).toLocaleString('es-CO')} COP`;
}

/** Mensaje de entrega: solo condiciones realmente implementadas. */
function buildFichaMessage({ code, plan, amount }) {
  return [
    '¡Gracias por tu compra! 🎉 Esta es tu ficha de WiFi de Río Royota.',
    '',
    `🎫 *Código:* ${code}`,
    `📶 *Plan:* ${plan.name}${plan.speed_limit ? ` (velocidad ${plan.speed_limit})` : ''}`,
    `⏱️ *Duración:* ${describeDuration(plan.duration)}`,
    `💵 *Valor pagado:* ${money(amount)}`,
    '',
    '*Cómo conectarte*',
    '1. Conéctate a la red WiFi de Río Royota.',
    `2. Abre el portal (${PORTAL}) y escribe el código una sola vez.`,
    '',
    '*Condiciones*',
    '• La ficha queda vinculada al primer dispositivo con el que la uses.',
    '• El tiempo corre de forma continua desde la primera activación; si te desconectas, puedes volver a entrar con el mismo dispositivo mientras siga vigente.',
    '• Vence al terminar el tiempo del plan o a medianoche de Colombia, lo que ocurra primero.',
    '• Una ficha que no has usado conserva su validez.',
    '',
    'Si pierdes el código, escribe «recuperar mi ficha» a este mismo WhatsApp.',
  ].join('\n');
}

class FichaError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/**
 * Registra (una sola vez por orden) el número del comprador y deja el mensaje en la cola.
 * Requisitos: consentimiento explícito, número válido y orden APPROVED con ficha entregada.
 */
async function enqueueFichaMessage({ reference, phone, consent }) {
  if (consent !== true) throw new FichaError(400, 'Debes autorizar el envío para continuar.');
  if (!REFERENCE.test(String(reference || ''))) throw new FichaError(400, 'Referencia inválida.');
  const target = normalizeCoPhone(phone);
  if (!target) throw new FichaError(400, 'Escribe un celular colombiano de 10 dígitos (ej. 3001234567).');

  const order = await wompiService.getPaymentOrder(reference, { strict: true });
  if (!order) throw new FichaError(404, 'No encontramos esa compra.');
  if (order.status !== 'APPROVED' || !order.voucher_code) throw new FichaError(409, 'El pago aún no está confirmado.');
  if (order.whatsapp_phone && !sameNumber(order.whatsapp_phone, target)) {
    throw new FichaError(409, 'Esta compra ya tiene un número de WhatsApp registrado.');
  }

  const plans = await getPlansLive();
  const plan = plans.find((p) => String(p.id) === String(order.plan_id)) ||
    { name: order.plan_name, duration: '', speed_limit: '' };
  const message = buildFichaMessage({ code: order.voucher_code, plan, amount: order.amount });
  const now = new Date();

  let duplicate = false;
  try {
    await createDoc('whatsapp_outbox', {
      kind: 'ficha',
      reference,
      target,
      message,
      sent: false,
      attempts: 0,
      created_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 24 * 3600 * 1000).toISOString(),
    }, `ficha_${reference}`);
  } catch (err) {
    if (err.code !== 'PRECONDITION_FAILED') throw err;
    duplicate = true;
  }
  if (!duplicate) {
    await wompiService.updatePaymentOrder(reference, {
      whatsapp_phone: target,
      whatsapp_consent_at: now.toISOString(),
    });
  }
  return { queued: !duplicate, duplicate };
}

/**
 * Recupera la ficha para quien la compró: solo si el WhatsApp que escribe es el número registrado con
 * consentimiento al pagar. No revela nada a otros números.
 */
async function recoverFichaReply(senderPhone) {
  const target = normalizeCoPhone(senderPhone) || String(senderPhone || '');
  const rows = target ? await runQuery({
    from: [{ collectionId: 'payment_orders' }],
    where: { fieldFilter: { field: { fieldPath: 'whatsapp_phone' }, op: 'EQUAL', value: { stringValue: normalizeCoPhone(senderPhone) || '' } } },
    limit: 10,
  }) : [];
  const since = Date.now() - RECOVERY_WINDOW_MS;
  const orders = rows
    .filter((o) => o.status === 'APPROVED' && o.voucher_code && sameNumber(o.whatsapp_phone, senderPhone) && Date.parse(o.paid_at || o.created_at) >= since)
    .sort((a, b) => String(b.paid_at || b.created_at).localeCompare(String(a.paid_at || a.created_at)));
  if (!orders.length) {
    return 'No encontré compras en línea recientes registradas con este WhatsApp. Si pagaste desde otro número o ya pasaron varios días, cuéntame y registro tu caso para que el personal lo revise.';
  }
  const order = orders[0];
  const voucher = await getDoc(`/vouchers/${encodeURIComponent(order.voucher_code)}`).catch(() => null);
  if (voucher?.status === 'expired') {
    return `Tu ficha *${order.voucher_code}* (${order.plan_name}) ya venció. Las fichas vencen al terminar su tiempo o a medianoche de Colombia. Puedes comprar otra en ${PORTAL} o en las casetas.`;
  }
  return `Tu ficha *${order.voucher_code}* (${order.plan_name}) sigue disponible. Conéctate al WiFi de Río Royota y escribe el código en ${PORTAL}. Si ya la usaste, entra con el mismo dispositivo.`;
}

const RECOVERY_INTENT = /\b(?:recuperar|recupero|recuperame|perdi|olvide|reenviar?|reenvia(?:me)?|enviame de nuevo)\b.*\b(?:ficha|codigo)\b|\b(?:ficha|codigo)\b.*\b(?:perdi|olvide|recuperar|de nuevo|otra vez)\b/;

module.exports = {
  normalizeCoPhone,
  buildFichaMessage,
  enqueueFichaMessage,
  recoverFichaReply,
  RECOVERY_INTENT,
  FichaError,
};
