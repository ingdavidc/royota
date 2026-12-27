/**
 * src/routes/payments.js
 * ─────────────────────────────────────────────────────────────
 * Endpoints para pagos en línea y QR dinámico Wompi:
 * - GET  /api/payments/wompi/config
 * - POST /api/payments/wompi/create-order
 * - GET  /api/payments/wompi/status/:reference
 * - POST /api/payments/wompi-webhook
 * - POST /api/payments/wompi/simulate-approval (Sandbox only)
 */
'use strict';

const { Router } = require('express');
const { authRequired, superadminRequired } = require('../middleware/auth');
const wompiService = require('../services/wompi-service');
const { isPlanAvailableOnline } = require('../services/online-payment-plans');
const { deliverVoucherIdempotently } = require('../services/payment-delivery-ssot');
const firestoreStore = require('../services/firestore-store');
const {
  getSettingsLive,
  getPlansLive,
  createDoc,
  normalizeMac,
  endPaymentPassSSOT,
  getWaTrialStatusSSOT,
} = firestoreStore;
const { CHECKOUT_TTL_MS } = require('../services/mikrotik-payment-access');
const { markStep, recentAttempts } = require('../services/payment-steps');
const { getBogotaMidnightMs } = require('../utils/helpers');
const { getDb } = require('../database');
const { enqueueFichaMessage, FichaError } = require('../services/whatsapp-ficha');
const { timingSafeEqual } = require('crypto');

// Compra controlada de prueba: con las compras públicas apagadas (online_purchase_active=0) solo se crea una orden
// real si la petición trae el encabezado X-Royota-Test igual a WOMPI_CONTROLLED_TEST_KEY (variable segura de Render).
function isControlledTestRequest(req) {
  const key = String(process.env.WOMPI_CONTROLLED_TEST_KEY || '');
  const given = String(req.headers['x-royota-test'] || '');
  if (key.length < 16 || given.length !== key.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(key));
}

const router = Router();

// Bloqueo en memoria para evitar doble entrega si webhook y polling llegan simultáneamente
const _approvingLocks = new Map();

async function closeFailedPayment(order, update) {
  const updated = await wompiService.updatePaymentOrder(order.reference, update);
  const mac = normalizeMac(order.client_mac);
  if (mac) {
    endPaymentPassSSOT({ mac, reference: order.reference }).catch((err) =>
      console.warn('[PaymentsRoute] No se pudo cerrar el acceso temporal:', err.message));
  }
  return updated;
}

/**
 * Procesa de forma idempotente y segura una transacción de Wompi asociada a una orden.
 * Garantiza verificación de monto y entrega atómica de una única ficha.
 */
async function processWompiTransactionUpdate(order, transaction) {
  if (!order || !transaction) return order;
  const ref = order.reference;

  if (_approvingLocks.has(ref)) {
    return _approvingLocks.get(ref);
  }

  const workPromise = (async () => {
    const freshOrder = (await wompiService.getPaymentOrder(ref)) || order;

    if (['TEST_APPROVED', 'PENDING_REVIEW'].includes(freshOrder.status) || (freshOrder.status === 'APPROVED' && freshOrder.voucher_code)) {
      return freshOrder;
    }

    const txStatus = String(transaction.status || '').toUpperCase();

    if (txStatus === 'APPROVED') {
      // Nunca entregar inventario comercial por transacciones de prueba.
      if (freshOrder.wompi_mode === 'sandbox') {
        return closeFailedPayment(freshOrder, {
          status: 'TEST_APPROVED',
          voucher_code: null,
          transaction_id: transaction.id || null,
          error_reason: 'Pago de prueba: no entrega ficha comercial',
        });
      }
      if (freshOrder.wompi_mode !== 'production') {
        throw new Error('Modo de pago no verificable');
      }

      const paidCents = Number(transaction.amount_in_cents || 0);
      const expectedCents = Number(freshOrder.amount_in_cents || 0);

      if (!Number.isSafeInteger(expectedCents) || expectedCents <= 0 || paidCents !== expectedCents || transaction.currency !== 'COP' || !transaction.id) {
        console.warn(`[Wompi] ⚠️ Monto/moneda inválida para ${ref}: pagado=${paidCents}, esperado=${expectedCents}, moneda=${transaction.currency}`);
        return closeFailedPayment(freshOrder, {
          status: 'ERROR',
          transaction_id: transaction.id,
          error_reason: `Monto o moneda inválida (${paidCents} vs ${expectedCents} ${transaction.currency || ''})`,
        });
      }

      // Idempotencia persistente en SQLite + Firestore: una orden/tx produce a lo sumo 1 revisión/entrega.
      try {
        const db = getDb();
        db.prepare(`
          INSERT OR IGNORE INTO payment_deliveries (payment_ref, transaction_id, mode, amount_cents, status)
          VALUES (?, ?, ?, ?, 'PENDING_REVIEW')
        `).run(ref, String(transaction.id), freshOrder.wompi_mode, paidCents);
      } catch (_) {}

      // Si ENABLE_LIVE_WOMPI_PAYMENTS !== 'true', las órdenes reales quedan en PENDING_REVIEW.
      if (process.env.ENABLE_LIVE_WOMPI_PAYMENTS === 'true') {
        const db = getDb();
        const plans = await getPlansLive({ db });
        const plan = plans.find((p) => String(p.id) === String(freshOrder.plan_id)) || {
          id: freshOrder.plan_id,
          name: freshOrder.plan_name,
          price: freshOrder.amount,
          duration: '1h',
          speed_limit: '2M/3M',
        };
        const delivery = await deliverVoucherIdempotently({
          reference: ref,
          transactionId: transaction.id,
          mode: freshOrder.wompi_mode,
          amountCents: paidCents,
          plan,
          senderPhone: freshOrder.client_phone || transaction.customer_email || 'Wompi Online',
          paymentMethod: `wompi_${String(transaction.payment_method_type || 'online').toLowerCase()}`,
          store: firestoreStore,
          db,
        });
        return wompiService.updatePaymentOrder(ref, {
          status: delivery.status,
          voucher_code: delivery.voucher_code,
          instant_ready: Boolean(delivery.instant_ready),
          transaction_id: transaction.id,
          payment_method_type: transaction.payment_method_type || 'online',
          wompi_reference: transaction.reference || null,
          paid_at: new Date().toISOString(),
        });
      }

      // Órdenes reales previas pasan a revisión manual para conciliación financiera hasta habilitar pagos reales.
      await createDoc('wompi_payment_reviews', {
        reference: ref,
        transaction_id: transaction.id,
        amount_in_cents: paidCents,
        plan_id: freshOrder.plan_id,
        client_phone: freshOrder.client_phone || '',
        status: 'PENDING_REVIEW',
        created_at: new Date().toISOString(),
      }, ref).catch((e) => { if (e.code !== 'PRECONDITION_FAILED') throw e; });

      return closeFailedPayment(freshOrder, {
        status: 'PENDING_REVIEW',
        voucher_code: null,
        transaction_id: transaction.id,
        payment_method_type: transaction.payment_method_type || 'online',
        wompi_reference: transaction.reference || null,
        paid_at: new Date().toISOString(),
        error_reason: 'Pago real pendiente de conciliación y entrega manual',
      });
    }

    if (txStatus === 'DECLINED' || txStatus === 'ERROR' || txStatus === 'VOIDED') {
      return closeFailedPayment(freshOrder, {
        status: txStatus,
        transaction_id: transaction.id,
        wompi_reference: transaction.reference || null,
      });
    }

    return freshOrder;
  })();

  _approvingLocks.set(ref, workPromise);
  try {
    return await workPromise;
  } finally {
    _approvingLocks.delete(ref);
  }
}

// GET /api/payments/wompi/config — Estado público para el portal cautivo
router.get('/wompi/config', async (_req, res) => {
  try {
    const s = await getSettingsLive({ db: getDb() });
    const wompiConf = await wompiService.getEffectiveWompiConfig();
    const isOnlineActive = s.online_purchase_active !== '0' && s.online_purchase_active !== 0 && s.online_purchase_active !== false;

    res.json({
      enabled: isOnlineActive,
      mode: wompiConf.mode,
      publicKey: wompiConf.publicKey,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/payments/wompi/create-order — Iniciar compra con Link / QR
router.post('/wompi/create-order', async (req, res) => {
  try {
    const { plan_id, plan_name = '', client_phone = '', client_mac = '' } = req.body;

    if (!plan_id && !plan_name) {
      return res.status(400).json({ error: 'plan_id o plan_name es requerido' });
    }

    const db = getDb();
    const mac = normalizeMac(client_mac);
    if (mac) {
      const attempt = await getWaTrialStatusSSOT({ mac, db, strict: true });
      if (attempt.blocked) {
        return res.status(attempt.inProgress ? 409 : 403).json({
          reason: attempt.inProgress ? 'PAYMENT_IN_PROGRESS' : 'PAY_AT_KIOSK',
          error: attempt.inProgress
            ? 'Ya hay un pago en curso para este equipo. Usa «Consultar mi pago».'
            : 'Tu intento de hoy terminó. Compra tu ficha en una caseta.',
        });
      }
    }
    const plans = await getPlansLive({ db });
    let plan = plan_id ? plans.find((p) => String(p.id) === String(plan_id)) : null;
    if (!plan && plan_name) {
      const normalized = String(plan_name).trim().toLowerCase();
      plan = plans.find((p) => String(p.name || '').trim().toLowerCase() === normalized);
    }

    if (!plan) {
      return res.status(404).json({ error: 'Plan no encontrado o no disponible' });
    }
    const liveEnabled = process.env.ENABLE_LIVE_WOMPI_PAYMENTS === 'true';
    const liveSettings = liveEnabled ? await getSettingsLive({ db }) : {};
    const publicOpen = liveEnabled && !['0', 0, 'false', false].includes(liveSettings.online_purchase_active);
    const controlled = liveEnabled && !publicOpen && isControlledTestRequest(req);
    if (!isPlanAvailableOnline(plan) && !controlled) {
      return res.status(422).json({
        reason: 'CASH_ONLY_PLAN',
        error: 'Este plan se compra en una caseta. Los pagos en línea están disponibles desde $5.000.',
      });
    }

    let orderMode = 'sandbox';
    if (liveEnabled && (publicOpen || controlled)) {
      const prod = await wompiService.getEffectiveWompiConfig('production');
      if (!prod.privateKey || !prod.eventsSecret || !prod.publicKey) {
        return res.status(503).json({ error: 'Pagos en línea no disponibles por configuración incompleta. Compra en caseta.' });
      }
      orderMode = 'production';
      if (controlled) console.log('[Wompi] Orden de prueba controlada solicitada.');
    } else {
      const mode = await wompiService.getEffectiveWompiConfig();
      if (mode.mode !== 'sandbox') {
        return res.status(403).json({ error: 'Pagos reales temporalmente pausados por seguridad. Compra en caseta.' });
      }
    }

    const now = new Date();
    const order = await wompiService.createPaymentOrder({
      overrideMode: orderMode,
      plan,
      clientPhone: String(client_phone).trim(),
      clientMac: String(client_mac).trim(),
      expiresAt: mac ? new Date(Math.min(now.getTime() + CHECKOUT_TTL_MS, getBogotaMidnightMs(now) + 1)).toISOString() : null,
    });

    res.status(201).json({
      success: true,
      order: mac ? { reference: order.reference, mode: order.mode, expiresAt: order.expiresAt } : order,
    });
  } catch (err) {
    console.error('[PaymentsRoute] Error en create-order:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/payments/wompi/whatsapp-delivery — el comprador (con la referencia de su orden APPROVED) autoriza
// recibir la ficha y las condiciones por WhatsApp. Una vez por orden; el pago ya lo confirmó Wompi.
const _waDeliveryHits = new Map();
router.post('/wompi/whatsapp-delivery', async (req, res) => {
  const ip = String(req.ip || '');
  const now = Date.now();
  const hits = (_waDeliveryHits.get(ip) || []).filter((t) => now - t < 60_000);
  if (hits.length >= Number(process.env.WA_DELIVERY_RATE_PER_MIN || 6)) return res.status(429).json({ error: 'Demasiados intentos. Espera un minuto.' });
  _waDeliveryHits.set(ip, [...hits, now]);
  try {
    const { reference, phone, consent } = req.body || {};
    const result = await enqueueFichaMessage({ reference, phone, consent });
    try { require('../services/whatsapp-bot').kickOutbox(); } catch (_) { /* el sondeo periódico lo enviará */ }
    return res.json({ success: true, queued: result.queued, duplicate: result.duplicate });
  } catch (err) {
    if (err instanceof FichaError) return res.status(err.status).json({ error: err.message });
    console.error('[PaymentsRoute] whatsapp-delivery:', err.message);
    return res.status(500).json({ error: 'No se pudo registrar el envío. Guarda tu código; está en esta pantalla.' });
  }
});

// GET /api/payments/wompi/attempts — Intentos de compra de las últimas 48 horas y hasta dónde llegó cada uno (solo el dueño)
router.get('/wompi/attempts', authRequired, superadminRequired, async (_req, res) => {
  try { res.set('Cache-Control', 'no-store').json({ attempts: await recentAttempts() }); } catch (err) {
    console.warn('[PasosCompra] consulta:', err.code || err.message);
    res.status(503).json({ error: 'No se pudieron consultar los intentos.' });
  }
});

// GET /api/payments/wompi/status/:reference — Polling y reconciliación activa del portal cautivo
router.get('/wompi/status/:reference', async (req, res) => {
  try {
    const { reference } = req.params;
    const txIdHint = req.query?.tx_id ? String(req.query.tx_id).trim() : null;

    let order = await wompiService.getPaymentOrder(reference);
    if (!order) {
      return res.status(404).json({ error: 'Orden no encontrada' });
    }

    // Reconciliación activa contra Wompi API si sigue PENDING
    if (order.status === 'PENDING') {
      const tx = await wompiService.reconcilePendingOrderFromWompi(order, txIdHint);
      if (tx && tx.status && tx.status !== 'PENDING') {
        order = await processWompiTransactionUpdate(order, tx);
      }
    }

    const mac = normalizeMac(order.client_mac);
    const linkActive = order.status === 'PENDING' &&
      (!order.checkout_expires_at || Date.parse(order.checkout_expires_at) > Date.now());
    const allowLink = linkActive && (!mac || (req.query.open_checkout === '1' &&
      (await getWaTrialStatusSSOT({ mac, reference, db: getDb(), strict: true })).checkoutReady));

    if (mac && req.query.tap === '1') markStep(order, 'tapped');
    if (mac && allowLink) markStep(order, 'opened');

    res.json({
      reference: order.reference,
      status: order.status, // PENDING | APPROVED | DECLINED | VOIDED | ERROR
      voucher_code: order.voucher_code || null,
      instant_ready: Boolean(order.instant_ready),
      plan_id: order.plan_id || null,
      amount: order.amount,
      plan_name: order.plan_name,
      checkout_expires_at: order.checkout_expires_at || null,
      payment_url: allowLink ? order.payment_url || null : null,
      qr_data_url: allowLink && !mac ? order.qr_data_url || null : null,
      mode: order.wompi_mode || 'production',
      paid_at: order.paid_at || null,
    });
  } catch (err) {
    console.error('[PaymentsRoute] Error en status:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/payments/wompi-webhook — Receptor oficial de eventos Wompi
router.post('/wompi-webhook', async (req, res) => {
  try {
    const body = req.body;
    const headerChecksum = req.headers['x-event-checksum'] || null;
    console.log('[WompiWebhook] Evento recibido:', body?.event, 'tx:', body?.data?.transaction?.id, 'link:', body?.data?.transaction?.payment_link_id);

    // 1. Validar integridad criptográfica del webhook
    const isValid = wompiService.verifyWebhookChecksum(body, null, headerChecksum);
    if (!isValid) {
      console.warn('[WompiWebhook] ⚠️ Checksum de firma inválido. Petición no autorizada.');
      return res.status(400).json({ error: 'Firma o checksum inválido' });
    }

    if (body.event !== 'transaction.updated') {
      return res.json({ received: true, ignored: true, reason: 'Evento no relevante' });
    }

    const transaction = body.data?.transaction;
    if (!transaction) {
      return res.status(400).json({ error: 'Estructura de transacción no encontrada' });
    }

    console.log(`[WompiWebhook] Transacción ${transaction.id} (ref=${transaction.reference}, link=${transaction.payment_link_id}) estado=${transaction.status}`);

    // 2. Buscar orden por reference o payment_link_id
    // Estricto: un fallo de lectura responde 500 (Wompi reintenta) en lugar de descartar el aviso.
    const existingOrder = await wompiService.findOrderForTransaction(transaction, { strict: true });
    if (!existingOrder) {
      const prod = await wompiService.getEffectiveWompiConfig('production');
      if (transaction.status === 'APPROVED' && transaction.id && prod.eventsSecret
          && wompiService.verifyWebhookChecksum(body, prod.eventsSecret, headerChecksum)) {
        // Pago real sin orden: queda registrado para conciliación manual.
        const reviewId = `TX_${String(transaction.id).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80)}`;
        await createDoc('wompi_payment_reviews', {
          reference: String(transaction.reference || ''),
          transaction_id: String(transaction.id),
          amount_in_cents: Number(transaction.amount_in_cents || 0),
          status: 'ORDER_NOT_FOUND',
          created_at: new Date().toISOString(),
        }, reviewId).catch((e) => { if (e.code !== 'PRECONDITION_FAILED') throw e; });
      }
      console.warn(`[WompiWebhook] Orden no registrada (ref=${transaction.reference}, link=${transaction.payment_link_id}).`);
      return res.json({ received: true, warning: 'Orden no registrada' });
    }

    // La firma general acepta ambos entornos: comprobar el secreto específico de la orden.
    if (!['sandbox', 'production'].includes(existingOrder.wompi_mode)) {
      return res.status(400).json({ error: 'Modo de orden inválido' });
    }
    const modeConfig = await wompiService.getEffectiveWompiConfig(existingOrder.wompi_mode);
    if (!modeConfig.eventsSecret || !wompiService.verifyWebhookChecksum(body, modeConfig.eventsSecret, headerChecksum)) {
      return res.status(400).json({ error: 'Firma no corresponde al entorno' });
    }

    const updated = await processWompiTransactionUpdate(existingOrder, transaction);

    return res.json({
      received: true,
      reference: updated.reference,
      status: updated.status,
      voucher_code: updated.voucher_code || null,
    });
  } catch (err) {
    console.error('[WompiWebhook] Error procesando webhook:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/payments/wompi/simulate-approval — Simulación aislada solo para superadmin en Sandbox
router.post('/wompi/simulate-approval', authRequired, superadminRequired, (_req, res) => {
  // Simulación sin efectos: jamás toca órdenes, ventas ni inventario.
  res.json({ success: true, status: 'TEST_APPROVED', voucher_code: null, message: 'Simulación aislada: no se ha generado ninguna ficha.' });
});

// GET /api/payments/reconciliation — Conciliación financiera (separa ingresos reales COP de pruebas/sandbox)
router.get('/reconciliation', authRequired, superadminRequired, async (_req, res) => {
  try {
    const db = getDb();
    const realSales = db.prepare(`
      SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total_cop
      FROM sales
      WHERE LOWER(COALESCE(payment_method, '')) NOT LIKE '%sandbox%'
        AND LOWER(COALESCE(payment_method, '')) NOT LIKE '%test%'
        AND LOWER(COALESCE(payment_method, '')) NOT LIKE '%sim%'
    `).get();
    const simulatedSales = db.prepare(`
      SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total_cop
      FROM sales
      WHERE LOWER(COALESCE(payment_method, '')) LIKE '%sandbox%'
         OR LOWER(COALESCE(payment_method, '')) LIKE '%test%'
         OR LOWER(COALESCE(payment_method, '')) LIKE '%sim%'
    `).get();
    const deliveries = db.prepare(`
      SELECT status, mode, COUNT(*) AS count, COALESCE(SUM(amount_cents), 0) AS total_cents
      FROM payment_deliveries
      GROUP BY status, mode
    `).all();
    res.json({
      currency: 'COP',
      livePaymentsEnabled: process.env.ENABLE_LIVE_WOMPI_PAYMENTS === 'true',
      realRevenueCop: Number(realSales?.total_cop || 0),
      realSalesCount: Number(realSales?.count || 0),
      simulatedRevenueCop: Number(simulatedSales?.total_cop || 0),
      simulatedSalesCount: Number(simulatedSales?.count || 0),
      deliveries,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
module.exports.processWompiTransactionUpdate = processWompiTransactionUpdate;
