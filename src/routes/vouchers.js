/**
 * src/routes/vouchers.js
 * ─────────────────────────────────────────────────────────────
 * Rutas completas de gestión de fichas (vouchers) con protección
 * atómica anti-TOCTOU y validación de MAC/cortesías.
 */
'use strict';

const { Router } = require('express');
const config     = require('../config');
const { getDb }  = require('../database');
const { authRequired, superadminRequired } = require('../middleware/auth');
const mikrotik           = require('../services/mikrotik-api');
const wompiService       = require('../services/wompi-service');
const { paymentAccessStatus, CHECKOUT_TTL_MS } = require('../services/mikrotik-payment-access');
const { markStep } = require('../services/payment-steps');
const { generateBatch, listBatches, getBatchVouchers, CHARSETS } = require('../services/voucher-generator');
const { getBogotaDateStr, getBogotaMidnightMs } = require('../utils/helpers');
const {
  REGEX_CODE,
  REGEX_MAC,
  normalizeMac,
  activateVoucherSSOT,
  getVoucherSSOT,
  getWaTrialStatusSSOT,
  requestTempPaymentPassSSOT,
  confirmTrialLoginSSOT,
  endPaymentPassSSOT,
  ackMikrotikOps,
  setDoc,
  enqueueMikrotikOp,
  persistManualBatchToFirestore,
  persistManualSaleToFirestore,
} = require('../services/firestore-store');
const { hasServiceAccount } = require('../services/firestore-client');

const { requestMealAccess, validCode, mealEnabled } = require('../services/meal-access');
const { courtesyPeek, courtesyRecord } = require('../services/courtesy-limits');
const router = Router();
const _activatingCodes = new Set();
const _trialRequests = new Set();

// ── GENERAR LOTE DE FICHAS ────────────────────────────────────
router.post('/generate', authRequired, async (req, res) => {
  const {
    plan_id,
    quantity    = 10,
    code_length = 8,
    charset     = 'full',
    group_size  = 0,
    separator   = '-',
    prefix      = '',
    note        = '',
  } = req.body;

  if (!plan_id) {
    return res.status(400).json({ error: 'plan_id es requerido' });
  }
  const qty = parseInt(quantity, 10);
  if (!Number.isInteger(qty) || qty < 1 || qty > 400) {
    return res.status(400).json({ error: 'quantity debe estar entre 1 y 400' });
  }

  const db = getDb();
  let result = null;
  try {
    result = await generateBatch({
      planId:     plan_id,
      quantity:   qty,
      codeLength: parseInt(code_length, 10),
      charset,
      groupSize:  parseInt(group_size, 10),
      separator,
      prefix:     String(prefix || '').toUpperCase(),
      batchNote:  note,
    });

    if (req.admin.id) {
      db.prepare(
        'UPDATE voucher_batches SET created_by = ? WHERE id = ?'
      ).run(req.admin.id, result.batchId);
    }

    if (hasServiceAccount()) {
      try {
        await persistManualBatchToFirestore({
          batchId: result.batchId,
          plan: result.plan,
          codes: result.codes,
          createdBy: req.admin.username || req.admin.id,
          note,
        });
      } catch (fsErr) {
        db.prepare('DELETE FROM vouchers WHERE batch_id = ?').run(result.batchId);
        db.prepare('DELETE FROM voucher_batches WHERE id = ?').run(result.batchId);
        return res.status(503).json({ error: 'No se pudo persistir el lote en Firestore; operación revertida' });
      }
    }

    res.status(201).json({
      message:   `${result.generated} fichas generadas exitosamente`,
      batch_id:  result.batchId,
      plan:      result.plan,
      codes:     result.codes,
      generated: result.generated,
    });
  } catch (err) {
    console.error('[Vouchers] Error generando lote:', err.message);
    res.status(400).json({ error: err.message });
  }
});

// ── ELIMINAR TODAS LAS FICHAS (Requiere Superadmin y flag explícito fuera de producción) ────
router.post('/clear-all', authRequired, superadminRequired, (req, res) => {
  if (process.env.NODE_ENV === 'production' || process.env.ALLOW_DESTRUCTIVE_RESET !== 'true') {
    return res.status(403).json({ error: 'Borrado masivo deshabilitado' });
  }
  const db = getDb();
  try {
    const tx = db.transaction(() => {
      db.prepare('DELETE FROM sales').run();
      db.prepare('DELETE FROM whatsapp_payments').run();
      db.prepare('DELETE FROM vouchers').run();
      db.prepare('DELETE FROM voucher_batches').run();
    });
    tx();
    console.log('[Vouchers] 🗑️ Todas las fichas locales y en cola fueron eliminadas por admin:', req.admin.username);
    res.json({ ok: true, message: 'Todas las fichas han sido eliminadas' });
  } catch (err) {
    console.error('[Vouchers] Error al limpiar fichas:', err);
    res.status(500).json({ error: 'Error al limpiar fichas' });
  }
});

// ── LISTAR FICHAS (con filtros y paginación) ──────────────────
router.get('/', authRequired, (req, res) => {
  const db = getDb();
  const {
    status,
    plan_id,
    batch_id,
    q,
    page  = 1,
    limit = 50,
  } = req.query;

  const parsedLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
  const parsedPage  = Math.max(1, parseInt(page, 10) || 1);

  const conditions = [];
  const params     = [];

  if (status === 'used_group') {
    conditions.push("v.status IN ('active', 'sold', 'expired')");
  } else if (status) {
    conditions.push('v.status = ?');
    params.push(status);
  }
  if (plan_id)  { conditions.push('v.plan_id = ?');        params.push(plan_id); }
  if (batch_id) { conditions.push('v.batch_id = ?');       params.push(batch_id); }
  if (q)        { conditions.push('v.code LIKE ?');        params.push(`%${String(q).toUpperCase()}%`); }

  const where  = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
  const offset = (parsedPage - 1) * parsedLimit;

  const vouchers = db.prepare(`
    SELECT v.id, v.code, v.status, v.created_at, v.sold_at, v.activated_at,
           v.expires_at, v.payment_method, v.buyer_note, v.mikrotik_synced,
           p.name  AS plan_name,
           p.duration, p.speed_limit, p.price,
           b.id    AS batch_id,
           a.username AS sold_by_name
    FROM vouchers v
    JOIN  plans p ON v.plan_id = p.id
    LEFT  JOIN voucher_batches b ON v.batch_id = b.id
    LEFT  JOIN admins a ON v.sold_by = a.id
    ${where}
    ORDER BY v.id DESC
    LIMIT ? OFFSET ?
  `).all(...params, parsedLimit, offset);

  const total = db.prepare(
    `SELECT COUNT(*) AS c FROM vouchers v ${where}`
  ).get(...params).c;

  res.json({
    vouchers,
    total,
    page:  parsedPage,
    limit: parsedLimit,
    pages: Math.ceil(total / parsedLimit),
  });
});

// ── ESTADÍSTICAS PARA DASHBOARD ───────────────────────────────
router.get('/stats', authRequired, (req, res) => {
  const db = getDb();

  const countByStatus = db.prepare(`
    SELECT status, COUNT(*) AS count FROM vouchers GROUP BY status
  `).all().reduce((acc, r) => ({ ...acc, [r.status]: r.count }), {});

  const bogotaDate = getBogotaDateStr();
  const bogotaStartUtc = new Date(`${bogotaDate}T05:00:00.000Z`).toISOString().replace('T', ' ').slice(0, 19);
  const bogotaEndUtc = new Date(new Date(`${bogotaDate}T05:00:00.000Z`).getTime() + 86400000 - 1).toISOString().replace('T', ' ').slice(0, 19);

  const revenueToday = db.prepare(`
    SELECT COALESCE(SUM(amount), 0) AS total
    FROM sales WHERE created_at >= ? AND created_at <= ?
  `).get(bogotaStartUtc, bogotaEndUtc).total;

  const revenueMonth = db.prepare(`
    SELECT COALESCE(SUM(amount), 0) AS total
    FROM sales WHERE strftime('%Y-%m', created_at) = strftime('%Y-%m', 'now')
  `).get().total;

  const revenueTotal = db.prepare(
    'SELECT COALESCE(SUM(amount), 0) AS total FROM sales'
  ).get().total;

  const topPlans = db.prepare(`
    SELECT p.name, COUNT(s.id) AS sales_count, SUM(s.amount) AS revenue
    FROM sales s JOIN plans p ON s.plan_id = p.id
    WHERE strftime('%Y-%m', s.created_at) = strftime('%Y-%m', 'now')
    GROUP BY s.plan_id ORDER BY revenue DESC LIMIT 5
  `).all();

  res.json({
    vouchers: {
      total:     Object.values(countByStatus).reduce((s, n) => s + n, 0),
      available: countByStatus.available || 0,
      sold:      countByStatus.sold      || 0,
      active:    countByStatus.active    || 0,
      expired:   countByStatus.expired   || 0,
      revoked:   countByStatus.revoked   || 0,
    },
    revenue: {
      today: revenueToday,
      month: revenueMonth,
      total: revenueTotal,
    },
    top_plans: topPlans,
  });
});

// ── HISTORIAL DE LOTES ────────────────────────────────────────
router.get('/batches', authRequired, (req, res) => {
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
  res.json(listBatches(limit));
});

// ── FICHAS DE UN LOTE (para impresión) ────────────────────────
router.get('/batch/:id', authRequired, (req, res) => {
  const { status } = req.query;
  const vouchers = getBatchVouchers(parseInt(req.params.id, 10), status || null);
  if (!vouchers.length) {
    return res.status(404).json({ error: 'Lote no encontrado o vacío' });
  }

  const db    = getDb();
  const batch = db.prepare(`
    SELECT b.*, p.name AS plan_name, p.price, p.duration, p.speed_limit
    FROM voucher_batches b JOIN plans p ON b.plan_id = p.id
    WHERE b.id = ?
  `).get(req.params.id);

  res.json({ batch, vouchers });
});

// ── CHARSETS DISPONIBLES ──────────────────────────────────────
router.get('/charsets', authRequired, (req, res) => {
  res.json(
    Object.entries(CHARSETS).map(([key, val]) => ({
      key,
      label:  val.label,
      sample: val.chars.slice(0, 10) + '...',
    }))
  );
});

// ── VENDER FICHA (registro de venta manual atómico) ───────────
router.post('/sell', authRequired, async (req, res) => {
  const {
    voucher_id,
    payment_method = 'efectivo',
    notes          = '',
    buyer_note     = '',
  } = req.body;

  if (!voucher_id) {
    return res.status(400).json({ error: 'voucher_id es requerido' });
  }

  const db = getDb();
  const sellerId = req.admin.id || null;

  const transaction = db.transaction(() => {
    const voucher = db.prepare(`
      SELECT v.*, p.price FROM vouchers v
      JOIN plans p ON v.plan_id = p.id
      WHERE v.id = ? AND v.status = 'available'
    `).get(voucher_id);

    if (!voucher) return null;

    const upd = db.prepare(`
      UPDATE vouchers
      SET status = 'sold', sold_at = datetime('now'),
          sold_by = ?, payment_method = ?, buyer_note = ?
      WHERE id = ? AND status = 'available'
    `).run(sellerId, payment_method, buyer_note, voucher_id);

    if (upd.changes !== 1) return null;

    db.prepare(`
      INSERT INTO sales (voucher_id, plan_id, amount, payment_method, seller_id, notes)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(voucher_id, voucher.plan_id, voucher.price, payment_method, sellerId, notes);

    return voucher;
  });

  const sold = transaction();
  if (!sold) {
    return res.status(404).json({ error: 'Ficha no encontrada o no disponible' });
  }

  if (hasServiceAccount()) {
    try {
      await persistManualSaleToFirestore({
        voucher: sold,
        amount: sold.price,
        paymentMethod: payment_method,
        sellerId,
        notes,
      });
    } catch (fsErr) {
      db.prepare(`
        UPDATE vouchers
        SET status = 'available', sold_at = NULL, sold_by = NULL, payment_method = 'efectivo', buyer_note = ''
        WHERE id = ?
      `).run(voucher_id);
      db.prepare('DELETE FROM sales WHERE voucher_id = ?').run(voucher_id);
      const status = fsErr.code === 'PRECONDITION_FAILED' ? 409 : 503;
      return res.status(status).json({ error: fsErr.message });
    }
  }

  res.json({ message: 'Venta registrada', code: sold.code, amount: sold.price });
});

// ── ACTIVAR FICHA — Portal cautivo (Atómico anti-TOCTOU) ──────
router.post('/activate', async (req, res) => {
  const { code } = req.body;
  if (!code) return res.status(400).json({ error: 'Código requerido' });

  const cleanCode = String(code).toUpperCase().trim();
  if (!REGEX_CODE.test(cleanCode)) {
    return res.status(400).json({ error: 'Formato de código inválido' });
  }

  if (_activatingCodes.has(cleanCode)) {
    return res.status(409).json({ error: 'Esta ficha ya está siendo procesada. Por favor espera un momento.' });
  }

  _activatingCodes.add(cleanCode);
  const startTime = Date.now();
  const db = getDb();

  try {
    const paymentRef = String(req.body.payment_reference || '').trim();
    const mac = normalizeMac(req.body.mac);
    let paymentOrder = null;
    if (mac && /^[\w-]{1,100}$/.test(paymentRef)) {
      paymentOrder = await wompiService.getPaymentOrder(paymentRef);
      if (!paymentOrder) {
        return res.status(202).json({ pending: true });
      }
      if (paymentOrder.status !== 'APPROVED' || paymentOrder.voucher_code !== cleanCode) {
        return res.status(409).json({ error: 'La ficha aún no está lista para esta orden.' });
      }
    }

    const boundPayment = paymentOrder && normalizeMac(paymentOrder.client_mac) === mac;
    const result = await activateVoucherSSOT({
      code: cleanCode,
      mac: req.body?.mac,
      db,
    });

    if (!result.ok) {
      return res.status(result.status || 400).json({
        error: result.error || 'Código inválido, ya utilizado o expirado',
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
      });
    }

    const v = result.voucher;
    let queuedForMikrotik = result.queuedForMikrotik;

    if (!result.reused && queuedForMikrotik && !config.mikrotik.cloudSyncOnly) {
      try {
        await mikrotik.createHotspotUser(v.code, v.code, {
          profile:         v.profile_name || v.plan_name,
          limitUptime:     v.duration,
          rateLimit:       v.speed_limit,
          sharedUsers:     1,
          comment:         'Ficha generada por sistema ROYOTA',
        });
        queuedForMikrotik = false;
        await ackMikrotikOps({ voucherCodes: [v.code], db });
      } catch (mkErr) {
        console.warn('[Activate] Aviso push directo MikroTik (usará Cloud Sync):', mkErr.message);
      }
    }

    if (boundPayment) {
      try {
        if (queuedForMikrotik || !(await endPaymentPassSSOT({ mac, paidCode: cleanCode, paidAt: paymentOrder.paid_at, reference: paymentRef }))) {
          return res.status(202).json({ pending: true });
        }
      } catch (err) {
        console.warn('[Activate] Aviso preparando el cambio de sesión:', err.message);
        return res.status(503).json({ error: 'No pudimos completar el cambio de conexión. Intenta conectar de nuevo con tu ficha.' });
      }
    }

    try {
      db.prepare(`
        INSERT INTO sync_log (action, voucher_code, status, http_status, response, duration_ms)
        VALUES ('create', ?, 'success', 200, ?, ?)
      `).run(v.code, result.reused ? 'Reingreso sesión activa' : 'Ficha activada SSOT', Date.now() - startTime);
    } catch (_) {}

    return res.json({
      message:           result.reused ? 'Sesión activa restaurada. ¡Bienvenido de nuevo!' : '¡Ficha activada! Ya puedes navegar.',
      code:              v.code,
      plan:              v.plan_name,
      duration:          v.duration,
      speed:             v.speed_limit,
      expires_at:        v.expires_at,
      remainingSeconds:  v.remainingSeconds,
      reused:            Boolean(result.reused),
      queuedForMikrotik: Boolean(queuedForMikrotik),
      retryWaitMs:       queuedForMikrotik ? 5500 : 500,
    });
  } catch (err) {
    console.warn('[Activate] Error temporal activando ficha:', err.message);
    return res.status(503).json({ error: 'El servicio de activación no está disponible en este momento.' });
  } finally {
    _activatingCodes.delete(cleanCode);
  }
});

// ── VERIFICAR ESTADO DE FICHA (portal, sin auth) ──────────────
router.get('/check/:code', async (req, res) => {
  const cleanCode = String(req.params.code || '').toUpperCase().trim();
  if (!REGEX_CODE.test(cleanCode)) {
    return res.status(400).json({ error: 'Formato de código inválido' });
  }
  let v = null;
  try {
    v = await getVoucherSSOT(cleanCode, getDb(), { throwOnOutage: true });
  } catch (err) {
    return res.status(err.status || 503).json({
      error: err.message || 'Base de datos temporalmente no disponible',
      errorCode: 'FIRESTORE_UNAVAILABLE',
    });
  }
  if (!v) return res.status(404).json({ error: 'Código no encontrado' });

  res.json({
    code: v.code,
    status: v.status,
    activated_at: v.activated_at || null,
    expires_at: v.expires_at || null,
    plan_name: v.plan_name || '',
    duration: v.duration || '',
    speed_limit: v.speed_limit || '',
  });
});

// ── REVOCAR FICHA ─────────────────────────────────────────────
router.post('/revoke/:id', authRequired, async (req, res) => {
  const db      = getDb();
  const paramId = String(req.params.id || '').trim();
  let voucher   = db.prepare('SELECT * FROM vouchers WHERE id = ? OR code = ?').get(paramId, paramId.toUpperCase());

  if (!voucher && hasServiceAccount()) {
    voucher = await getVoucherSSOT(paramId.toUpperCase(), null);
  }

  if (!voucher) return res.status(404).json({ error: 'Ficha no encontrada' });
  if (['expired', 'revoked'].includes(voucher.status)) {
    return res.status(400).json({ error: `La ficha ya está en estado: ${voucher.status}` });
  }

  const startTime = Date.now();

  try {
    if (voucher.mikrotik_synced && voucher.status === 'active' && !config.mikrotik.cloudSyncOnly) {
      await mikrotik.kickActiveUser(voucher.code);
      const mkUser = await mikrotik.findHotspotUser(voucher.code);
      if (mkUser) await mikrotik.removeHotspotUser(mkUser['.id']);
    }

    if (voucher.id) {
      db.prepare("UPDATE vouchers SET status = 'revoked' WHERE id = ?").run(voucher.id);
    }

    if (hasServiceAccount()) {
      await setDoc(`/vouchers/${encodeURIComponent(voucher.code)}`, {
        status: 'revoked',
        revoked_at: new Date().toISOString(),
      }).catch(() => {});
      await enqueueMikrotikOp({
        op_id: `REMOVE_${voucher.code}`,
        action: 'remove_user',
        code: voucher.code,
      }).catch(() => {});
    }

    db.prepare(`
      INSERT INTO sync_log (action, voucher_code, status, response, duration_ms)
      VALUES ('delete', ?, 'success', 'Ficha revocada por admin', ?)
    `).run(voucher.code, Date.now() - startTime);

    res.json({ message: 'Ficha revocada exitosamente' });
  } catch (err) {
    console.error('[Revoke] Error:', err.message);
    res.status(500).json({ error: `Error al revocar: ${err.message}` });
  }
});

/**
 * Referencia del pago aprobado de este equipo cuya ficha nadie ha usado. El iPhone puede cerrar la ventana del WiFi cuando el cliente
 * pasa a la aplicación del banco: al volver al portal no queda rastro de la compra y sin esto habría pagado sin ver su ficha.
 */
async function unusedPaidReference(reference, mac) {
  if (!reference) return null;
  try {
    const order = await wompiService.getPaymentOrder(reference);
    if (order?.status !== 'APPROVED' || !order.voucher_code || normalizeMac(order.client_mac) !== mac) return null;
    const voucher = await getVoucherSSOT(order.voucher_code, null);
    return voucher?.status === 'sold' && !voucher.activated_at ? reference : null;
  } catch (err) {
    console.warn('[Trial] No se pudo revisar si hay una ficha pagada sin usar:', err.message);
    return null;
  }
}

// ── PERMISO DE PAGO TEMPORAL ──────────────────────────────────
router.get('/trial/status', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const rawMac = String(req.query.mac || '').trim().toUpperCase().replace(/-/g, ':');
  const now = new Date();
  const dateStr = getBogotaDateStr(now);
  const resetsAt = new Date(getBogotaMidnightMs(now) + 1).toISOString();
  if (!REGEX_MAC.test(rawMac)) {
    return res.json({ date: dateStr, resetsAt, attempts: 0, blocked: false, remaining: 2, maxAttempts: 2, durationMinutes: CHECKOUT_TTL_MS / 60_000, inProgress: false, unblocked: false });
  }
  const st = await getWaTrialStatusSSOT({ mac: rawMac, db: getDb() });
  res.json({
    mac: rawMac,
    date: dateStr,
    resetsAt,
    attempts: st.attempts,
    remaining: st.remaining,
    maxAttempts: st.maxAttempts || 2,
    durationMinutes: st.durationMinutes || CHECKOUT_TTL_MS / 60_000,
    blocked: st.blocked,
    inProgress: st.inProgress,
    loginConfirmed: Boolean(st.loginConfirmed),
    expiresAt: st.expiresAt || null,
    remainingSeconds: st.remainingSeconds ?? null,
    unblocked: !st.blocked && st.attempts === 0,
    paidReference: await unusedPaidReference(st.paymentReference, rawMac),
  });
});

router.post('/trial/confirm-login', async (req, res) => {
  const mac = normalizeMac(req.body?.mac);
  const reference = String(req.body?.reference || '').trim() || null;
  if (!mac) return res.status(400).json({ error: 'MAC requerida' });
  if (_trialRequests.has(mac)) {
    return res.status(429).json({ error: 'Confirmación en curso para este dispositivo.' });
  }
  _trialRequests.add(mac);
  try {
    const out = await confirmTrialLoginSSOT({ mac, reference, db: getDb() });
    if (!out.ok) return res.status(out.status || 400).json({ error: out.error || 'No hay pase activo para confirmar.', pending: Boolean(out.pending) });
    res.json(out);
  } catch (err) {
    if (err.code === 'PRECONDITION_FAILED') return res.status(409).json({ error: 'Conflicto concurrente confirmando pase.' });
    res.status(503).json({ error: 'No se pudo confirmar inicio de cortesía.' });
  } finally {
    _trialRequests.delete(mac);
  }
});

router.get('/trial/access', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(paymentAccessStatus());
});

// Pagar el consumo del restaurante: 3 minutos con el mismo filtro de la compra en línea (services/meal-access.js).
router.post('/trial/meal', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const mac = normalizeMac(req.body?.mac);
  if (!mealEnabled()) return res.status(403).json({ reason: 'MEAL_OFF', error: 'Este servicio no está disponible en este momento.' });
  if (!mac) return res.status(400).json({ reason: 'MEAL_NO_WIFI', error: 'Conéctate al WiFi escaneando el QR del restaurante.' });
  let valid;
  try { valid = await validCode(req.body?.code); } catch (err) {
    console.warn('[Restaurante] No se pudo leer el código:', err.message);
    return res.status(503).json({ reason: 'BUSY', error: 'No pudimos revisar el código. Intenta de nuevo en unos segundos.' });
  }
  if (!valid) return res.status(403).json({ reason: 'MEAL_BAD_CODE', error: 'Ese código no es correcto. Es el que está junto al QR del restaurante.' });
  if (!paymentAccessStatus().ready) return res.status(503).json({ reason: 'WIFI_NOT_READY', error: 'El WiFi se está preparando. Intenta de nuevo en un momento.' });
  const lock = `meal|${mac}`;
  if (_trialRequests.has(lock)) return res.status(202).json({ pending: true });
  _trialRequests.add(lock);
  try {
    const { status, ...out } = await requestMealAccess({ mac });
    return res.status(status).json(out);
  } catch (err) {
    console.warn('[Restaurante] No se pudo preparar el acceso:', err.message);
    return res.status(503).json({ reason: 'BUSY', error: 'No pudimos preparar el acceso. Intenta de nuevo en unos segundos.' });
  } finally {
    _trialRequests.delete(lock);
  }
});

router.post('/trial/request', async (req, res) => {
  const mac = normalizeMac(req.body?.mac);
  const reference = String(req.body?.reference || '').trim();
  if (!mac || !/^[\w-]{1,100}$/.test(reference)) {
    return res.status(400).json({ error: 'Elige tu plan desde el portal del WiFi para iniciar el pago.' });
  }
  if (_trialRequests.has(mac)) {
    return res.status(429).json({ error: 'Solicitud en curso para este dispositivo.' });
  }
  _trialRequests.add(mac);
  try {
    const order = await wompiService.getPaymentOrder(reference);
    if (!order || normalizeMac(order.client_mac) !== mac) {
      return res.status(409).json({ error: 'Este pago no admite acceso temporal. Consulta el estado de tu orden.' });
    }
    if (['DECLINED', 'ERROR', 'VOIDED'].includes(order.status)) {
      return res.status(403).json({ reason: 'PAY_AT_KIOSK' });
    }
    if (order.status !== 'PENDING') {
      return res.status(409).json({ error: 'Consulta el resultado de tu pago.' });
    }
    const createdAt = Date.parse(order.created_at);
    if (Number.isFinite(createdAt) && getBogotaDateStr(new Date(createdAt)) !== getBogotaDateStr()) {
      return res.status(410).json({
        reason: 'CHECKOUT_LINK_EXPIRED',
        error: 'El enlace corresponde al día anterior. Elige un plan para usar tu intento de hoy.',
      });
    }
    markStep(order, 'requested');
    if (!paymentAccessStatus().ready) {
      markStep(order, 'denied', 'WIFI_NOT_READY');
      return res.status(503).json({ reason: 'WIFI_NOT_READY', error: 'El WiFi aún no está listo para abrir el pago. Intenta nuevamente o compra en una caseta.' });
    }

    const gate = courtesyPeek(`${mac}|${reference}`);
    if (!gate.ok) {
      markStep(order, 'denied', 'LIMITE');
      return res.status(429).json({ reason: gate.reason, error: 'Hay muchos accesos de pago en este momento. Intenta en unos minutos o compra en una caseta.' });
    }
    const outcome = await requestTempPaymentPassSSOT({
      mac, reference, linkExpiresAt: order.checkout_expires_at, db: getDb(),
    });
    if (!outcome.allowed) markStep(order, 'denied', outcome.reason);
    if (!outcome.allowed) return res.status(outcome.status).json({ error: outcome.error, reason: outcome.reason });
    courtesyRecord(`${mac}|${reference}`);
    if (!outcome.ready) return res.status(202).json({ pending: true, expiresAt: outcome.expiresAt, retryWaitMs: 2500 });

    markStep(order, 'access');
    res.json({
      ok: true,
      code: outcome.tempCode,
      expiresAt: outcome.expiresAt,
    });
  } catch (err) {
    if (err.code === 'PRECONDITION_FAILED') return res.status(202).json({ pending: true, retryWaitMs: 2500 });
    console.warn('[Trial] Error temporal preparando el acceso de pago:', err.message);
    return res.status(503).json({ error: 'No pudimos preparar el WiFi para el pago. Intenta de nuevo en unos segundos.' });
  } finally {
    _trialRequests.delete(mac);
  }
});

module.exports = router;
