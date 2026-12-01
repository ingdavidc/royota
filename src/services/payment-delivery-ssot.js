/**
 * src/services/payment-delivery-ssot.js
 * ─────────────────────────────────────────────────────────────
 * Idempotencia persistente SSOT con:
 * - Lease exclusivo con fencing (`lease_owner` + `lease_expires_at` + `updateTime`)
 * - Re-verificación de lease antes de reclamar y al confirmar (`updateTime`)
 * - Recuperación automática de bloqueos huérfanos (`payment_tx_locks` sin `payment_deliveries`)
 * - Recuperación idempotente de ficha, venta (`SALE_<txId>`) y cola MikroTik (`CREATE_WSP_<code>`)
 */
'use strict';

const { randomUUID } = require('node:crypto');

const LEASE_TTL_MS = 30_000;

async function deliverVoucherIdempotently({
  reference,
  transactionId,
  mode,
  amountCents,
  plan,
  senderPhone,
  paymentMethod,
  store,
}) {
  if (!reference || !transactionId) {
    throw new Error('reference y transactionId son requeridos para entrega idempotente');
  }
  if (mode !== 'production') {
    return { status: 'TEST_APPROVED', voucher_code: null, recovered: false };
  }

  const txStr = String(transactionId);
  const workerId = randomUUID();
  const nowMs = Date.now();
  const leaseExpiresAt = new Date(nowMs + LEASE_TTL_MS).toISOString();
  const deliveryPath = `/payment_deliveries/${encodeURIComponent(reference)}`;
  const txLockPath = `/payment_tx_locks/${encodeURIComponent(txStr)}`;

  let existing = await store.getDoc(deliveryPath);

  if (existing) {
    if (existing.transaction_id && String(existing.transaction_id) !== txStr) {
      throw new Error('REFERENCE_TX_MISMATCH');
    }
    if (existing.voucher_code && existing.status === 'APPROVED') {
      return {
        status: 'APPROVED',
        voucher_code: existing.voucher_code,
        instant_ready: Boolean(existing.instant_ready),
        recovered: true,
      };
    }
    const curLeaseExp = Date.parse(existing.lease_expires_at || '');
    if (Number.isFinite(curLeaseExp) && curLeaseExp > nowMs && existing.lease_owner && existing.lease_owner !== workerId) {
      throw new Error('TX_IN_FLIGHT_OR_DUPLICATE');
    }
    try {
      existing = await store.setDoc(
        deliveryPath,
        { lease_owner: workerId, lease_expires_at: leaseExpiresAt },
        { merge: true, ...(existing._updateTime ? { updateTime: existing._updateTime } : {}) }
      );
    } catch (err) {
      if (err.code === 'PRECONDITION_FAILED') {
        const after = await store.getDoc(deliveryPath);
        if (after?.voucher_code && after.status === 'APPROVED') {
          return { status: 'APPROVED', voucher_code: after.voucher_code, instant_ready: Boolean(after.instant_ready), recovered: true };
        }
        throw new Error('TX_IN_FLIGHT_OR_DUPLICATE');
      }
      throw err;
    }
  } else {
    try {
      await store.createDoc('payment_tx_locks', {
        reference,
        transaction_id: txStr,
        created_at: new Date(nowMs).toISOString(),
      }, txStr);
    } catch (err) {
      if (err.code !== 'PRECONDITION_FAILED') throw err;
      const lockDoc = await store.getDoc(txLockPath);
      if (lockDoc && lockDoc.reference && lockDoc.reference !== reference) {
        throw new Error('TX_USED_BY_OTHER_REFERENCE');
      }
      const again = await store.getDoc(deliveryPath);
      if (again && again.voucher_code && again.status === 'APPROVED') {
        return { status: 'APPROVED', voucher_code: again.voucher_code, instant_ready: Boolean(again.instant_ready), recovered: true };
      }
      if (again) {
        throw new Error('TX_IN_FLIGHT_OR_DUPLICATE');
      }
    }

    try {
      existing = await store.createDoc('payment_deliveries', {
        reference,
        transaction_id: txStr,
        mode,
        amount_cents: Number(amountCents || 0),
        status: 'RESERVING',
        voucher_code: null,
        lease_owner: workerId,
        lease_expires_at: leaseExpiresAt,
        created_at: new Date(nowMs).toISOString(),
      }, reference);
    } catch (err) {
      if (err.code === 'PRECONDITION_FAILED') {
        throw new Error('TX_IN_FLIGHT_OR_DUPLICATE');
      }
      throw err;
    }
  }

  // Fencing atómico antes de reclamar: si otro worker tomó el lease expirado mientras nos retrasamos,
  // updateTime falla con PRECONDITION_FAILED antes de tocar el inventario.
  try {
    existing = await store.setDoc(
      deliveryPath,
      { claim_fence: workerId, lease_expires_at: new Date(Date.now() + LEASE_TTL_MS).toISOString() },
      { merge: true, ...(existing._updateTime ? { updateTime: existing._updateTime } : {}) }
    );
  } catch (err) {
    if (err.code === 'PRECONDITION_FAILED') {
      const after = await store.getDoc(deliveryPath);
      if (after?.voucher_code && after.status === 'APPROVED') {
        return { status: 'APPROVED', voucher_code: after.voucher_code, instant_ready: Boolean(after.instant_ready), recovered: true };
      }
      throw new Error('TX_IN_FLIGHT_OR_DUPLICATE');
    }
    throw err;
  }

  let claim = typeof store.findClaimedVoucherForPayment === 'function'
    ? await store.findClaimedVoucherForPayment({ reference, transactionId: txStr })
    : null;
  const wasRecoveredClaim = Boolean(claim);

  if (!claim) {
    // Segundo fencing obligatorio DESPUÉS de consultar inventario: si el lease expiró
    // mientras se consultaba findClaimedVoucherForPayment, este setDoc falla con
    // PRECONDITION_FAILED antes de tocar el inventario, y deliveryFence además vincula
    // el :commit atómico de Firestore.
    try {
      existing = await store.setDoc(
        deliveryPath,
        { claim_stage: 'CLAIMING', claim_fence: workerId },
        { merge: true, ...(existing._updateTime ? { updateTime: existing._updateTime } : {}) }
      );
    } catch (err) {
      if (err.code === 'PRECONDITION_FAILED') {
        const after = await store.getDoc(deliveryPath);
        if (after?.voucher_code && after.status === 'APPROVED') {
          return { status: 'APPROVED', voucher_code: after.voucher_code, instant_ready: Boolean(after.instant_ready), recovered: true };
        }
        throw new Error('TX_IN_FLIGHT_OR_DUPLICATE');
      }
      throw err;
    }

    try {
      claim = await store.claimBotPoolVoucherSSOT({
        plan,
        senderPhone,
        paymentId: txStr,
        paymentRef: reference,
        paymentMethod,
        db: null,
        deliveryFence: {
          deliveryPath,
          updateTime: existing._updateTime || null,
          expectedWorkerId: workerId,
        },
      });
    } catch (err) {
      if (err.code === 'PRECONDITION_FAILED' || err.message === 'DELIVERY_FENCE_LOST') {
        const after = await store.getDoc(deliveryPath);
        if (after?.voucher_code && after.status === 'APPROVED') {
          return { status: 'APPROVED', voucher_code: after.voucher_code, instant_ready: Boolean(after.instant_ready), recovered: true };
        }
        throw new Error('TX_IN_FLIGHT_OR_DUPLICATE');
      }
      throw err;
    }
  } else if (typeof store.ensurePostClaimSideEffects === 'function') {
    await store.ensurePostClaimSideEffects({
      voucher: claim.voucher || { code: claim.code, mikrotik_synced: claim.instantReady },
      plan,
      senderPhone,
      paymentId: txStr,
      paymentMethod,
    });
  }

  const finalUpdateTime = claim.deliveryUpdateTime || existing._updateTime || null;
  try {
    await store.setDoc(deliveryPath, {
      status: 'APPROVED',
      voucher_code: claim.code,
      instant_ready: Boolean(claim.instantReady),
      lease_owner: null,
      lease_expires_at: null,
      delivered_at: new Date().toISOString(),
    }, { merge: true, ...(finalUpdateTime ? { updateTime: finalUpdateTime } : {}) });
  } catch (err) {
    if (err.code === 'PRECONDITION_FAILED') {
      const after = await store.getDoc(deliveryPath);
      if (after?.voucher_code && after.status === 'APPROVED') {
        return { status: 'APPROVED', voucher_code: after.voucher_code, instant_ready: Boolean(after.instant_ready), recovered: true };
      }
    }
    throw err;
  }

  return {
    status: 'APPROVED',
    voucher_code: claim.code,
    instant_ready: Boolean(claim.instantReady),
    recovered: wasRecoveredClaim,
  };
}

module.exports = { deliverVoucherIdempotently, LEASE_TTL_MS };
