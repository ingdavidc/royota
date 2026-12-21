'use strict';

/**
 * Acceso del vendedor de caseta por WhatsApp.
 * - Solo números autorizados (SELLER_WHATSAPP_PHONES) y con PIN de gestión (SELLER_PIN_HASH, scrypt).
 * - Comandos: «activas» y «cambiar <ficha reclamada> <ficha nueva>» (con confirmación «SI»).
 * - Los mensajes del vendedor nunca pasan por la IA ni quedan en el historial del bot.
 */

const crypto = require('node:crypto');

const SESSION_MS = 10 * 60_000;
const PIN_PROMPT_MS = 2 * 60_000;
const CONFIRM_MS = 2 * 60_000;
const CLAIM_WINDOW_MS = 15 * 60_000;
const MAX_FAILURES = 3;
const LOCK_MS = 30 * 60_000;
const ROUTER_STALE_MS = 5 * 60_000;
const CODE_RE = /^[A-Z0-9]{4,16}$/;
const MENU = 'Opciones de gestión:\n• *activas*: fichas en uso ahora\n• *cambiar ABC123 XYZ789*: anula la ficha reclamada y la reemplaza por la nueva en la misma venta (solo en los primeros 15 minutos)\n• *salir*: cerrar la sesión';

function normalizePhone(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 10 && digits.startsWith('3')) digits = `57${digits}`;
  return digits;
}

function hashPin(pin, salt = crypto.randomBytes(16)) {
  const hash = crypto.scryptSync(String(pin), salt, 32);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPin(pin, stored) {
  const [kind, saltHex, hashHex] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !saltHex || !hashHex || !pin) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(String(pin), Buffer.from(saltHex, 'hex'), expected.length);
  return expected.length === 32 && crypto.timingSafeEqual(actual, expected);
}

function clock(iso) {
  return new Date(iso).toLocaleTimeString('es-CO', { timeZone: 'America/Bogota', hour: '2-digit', minute: '2-digit', hour12: false });
}

function defaultDeps() {
  const store = require('./firestore-store');
  const { commitWrites, getDocumentResourceName, toFirestoreFields } = require('./firestore-client');
  return {
    getDoc: store.getDoc,
    runQuery: store.runQuery,
    enqueueMikrotikOp: store.enqueueMikrotikOp,
    isExpired: store.isVoucherExpiredSSOT,
    commit: async (writes) => {
      const res = await commitWrites(writes.map((w) => ({
        update: { name: getDocumentResourceName(w.path), fields: toFirestoreFields(w.fields) },
        ...(w.merge ? { updateMask: { fieldPaths: Object.keys(w.fields) } } : {}),
        currentDocument: w.updateTime ? { updateTime: w.updateTime } : { exists: false },
      })));
      return res.ok;
    },
    markLocalRevoked: (code) => {
      try {
        require('../database').getDb().prepare("UPDATE vouchers SET status = 'revoked' WHERE code = ?").run(code);
      } catch (_) { /* la caché local se reconstruye desde Firestore */ }
    },
  };
}

function createSellerDesk({ phones = process.env.SELLER_WHATSAPP_PHONES, pinHash = process.env.SELLER_PIN_HASH, deps } = {}) {
  const allowed = new Set(String(phones || '').split(',').map(normalizePhone).filter((p) => p.length >= 10));
  const sessions = new Map();
  const failures = new Map();
  let _deps = deps;
  const d = () => (_deps ||= defaultDeps());

  async function routerWarning(now) {
    const telem = await d().getDoc('/telemetry/mikrotik').catch(() => null);
    const last = telem?.lastSeen ? Date.parse(telem.lastSeen) : NaN;
    if (Number.isFinite(last) && now - last <= ROUTER_STALE_MS) return '';
    const since = Number.isFinite(last) ? ` desde el ${new Date(last).toLocaleString('es-CO', { timeZone: 'America/Bogota', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })}` : '';
    return `\n\n⚠️ El router no se reporta${since}. Lo que ves puede no coincidir con el router, y la anulación se aplicará allí cuando vuelva a conectarse.`;
  }

  async function listActive(now) {
    const rows = await d().runQuery({
      from: [{ collectionId: 'vouchers' }],
      where: { fieldFilter: { field: { fieldPath: 'status' }, op: 'EQUAL', value: { stringValue: 'active' } } },
      limit: 100,
    });
    const active = rows.filter((v) => !d().isExpired(v, now))
      .sort((a, b) => String(a.expires_at || '').localeCompare(String(b.expires_at || '')));
    const warning = await routerWarning(now);
    if (!active.length) return `No hay fichas activas en este momento.${warning}`;
    const lines = active.slice(0, 15).map((v) => {
      const left = v.expires_at ? Math.max(0, Math.round((Date.parse(v.expires_at) - now) / 60_000)) : null;
      return `• ${v.code || v._id} · ${v.plan_name || 'WiFi'}${v.activated_at ? ` · desde ${clock(v.activated_at)}` : ''}${left !== null ? ` · quedan ${left} min` : ''}`;
    });
    const more = active.length > 15 ? `\n…y ${active.length - 15} más.` : '';
    return `Fichas activas: *${active.length}*\n${lines.join('\n')}${more}${warning}`;
  }

  async function prepareReplacement(oldCode, newCode, now) {
    if (!CODE_RE.test(oldCode) || !CODE_RE.test(newCode)) return { reply: 'Revisa los códigos. Ejemplo: *cambiar ABC123 XYZ789*' };
    if (oldCode === newCode) return { reply: 'La ficha nueva debe ser distinta de la reclamada.' };
    const [oldV, newV] = await Promise.all([
      d().getDoc(`/vouchers/${encodeURIComponent(oldCode)}`),
      d().getDoc(`/vouchers/${encodeURIComponent(newCode)}`),
    ]);
    if (!oldV) return { reply: `No encontré la ficha reclamada ${oldCode}.` };
    if (!['available', 'sold', 'active'].includes(oldV.status)) return { reply: `La ficha ${oldCode} no se puede cambiar (estado: ${oldV.status}).` };
    if (!newV || newV.status !== 'available') return { reply: `La ficha nueva ${newCode} no está disponible para entregar.` };
    if (String(oldV.plan_id || '') !== String(newV.plan_id || '')) return { reply: 'Las dos fichas deben ser del mismo plan.' };
    const startedAt = oldV.activated_at || oldV.sold_at;
    if (oldV.status !== 'available') {
      const start = Date.parse(startedAt || '');
      if (!Number.isFinite(start)) return { reply: `No pude confirmar a qué hora empezó la ficha ${oldCode}. Consulta al administrador.` };
      if (now - start > CLAIM_WINDOW_MS) return { reply: `La ficha ${oldCode} empezó a las ${clock(startedAt)}. Ya pasaron más de 15 minutos y no se puede cambiar desde aquí.` };
    }
    const sales = await d().runQuery({
      from: [{ collectionId: 'sales' }],
      where: { fieldFilter: { field: { fieldPath: 'voucher_code' }, op: 'EQUAL', value: { stringValue: oldCode } } },
      limit: 2,
    });
    if (sales.length > 1) return { reply: `La ficha ${oldCode} tiene más de una venta registrada. Consulta al administrador.` };
    const pending = { oldCode, newCode, oldV, newV, sale: sales[0] || null, until: now + CONFIRM_MS };
    const saleText = pending.sale ? 'La venta se conserva y pasa a la ficha nueva.' : 'La ficha reclamada no tiene venta registrada todavía; la venta se registrará cuando el cliente active la nueva.';
    return {
      pending,
      reply: `Vas a *anular ${oldCode}* y entregar *${newCode}* (${oldV.plan_name || newV.plan_name || 'mismo plan'}). ${saleText}\n\nResponde *SI* para confirmar o *NO* para cancelar.`,
    };
  }

  async function executeReplacement(p, phone, now) {
    const nowIso = new Date(now).toISOString();
    const keepsSale = p.oldV.status !== 'available';
    const writes = [
      {
        path: `vouchers/${encodeURIComponent(p.oldCode)}`, merge: true, updateTime: p.oldV._updateTime,
        fields: { status: 'revoked', revoked_at: nowIso, revoked_reason: 'reclamo_caseta', replaced_by_code: p.newCode, revoked_by: phone },
      },
      {
        path: `vouchers/${encodeURIComponent(p.newCode)}`, merge: true, updateTime: p.newV._updateTime,
        fields: keepsSale
          ? { status: 'sold', is_sold: true, sold_at: p.oldV.sold_at || p.oldV.activated_at, payment_method: p.oldV.payment_method || 'reemplazo_caseta', replaces_code: p.oldCode }
          : { replaces_code: p.oldCode },
      },
      {
        path: `seller_actions/REPLACE_${p.oldCode}_${now}`,
        fields: { action: 'replace_voucher', old_code: p.oldCode, new_code: p.newCode, sale_id: p.sale?._id || null, seller_phone: phone, created_at: nowIso },
      },
    ];
    if (p.sale) {
      writes.push({
        path: `sales/${encodeURIComponent(p.sale._id)}`, merge: true, updateTime: p.sale._updateTime,
        fields: { voucher_code: p.newCode, replaced_from: p.oldCode, replaced_at: nowIso },
      });
    }
    if (!await d().commit(writes)) {
      return 'No se hizo ningún cambio: una de las fichas cambió mientras tanto. Vuelve a escribir el comando *cambiar*.';
    }
    d().markLocalRevoked(p.oldCode);
    await d().enqueueMikrotikOp({ op_id: `REMOVE_${p.oldCode}`, action: 'remove_user', code: p.oldCode }).catch(() => {});
    return `Listo. *${p.oldCode}* quedó anulada. Entrega al cliente la ficha *${p.newCode}*.${keepsSale ? ' La venta se conservó.' : ''}${await routerWarning(now)}`;
  }

  /** Devuelve la respuesta del modo vendedor, o null si el mensaje sigue el flujo normal del bot. */
  async function handle({ phone, text, now = Date.now() }) {
    const who = normalizePhone(phone);
    if (!who || !allowed.has(who) || !pinHash) return null;
    const raw = String(text || '').trim();
    const t = raw.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ');
    const isEntry = /^(?:vendedor|gestion|caseta)$/.test(t);
    const lock = failures.get(who);
    if (lock?.lockedUntil > now) return isEntry || sessions.has(who) ? 'Acceso de gestión bloqueado por intentos fallidos. Intenta más tarde.' : null;

    let s = sessions.get(who);
    if (s && s.until <= now) { sessions.delete(who); s = null; }

    if (!s) {
      if (!isEntry) return null;
      sessions.set(who, { stage: 'pin', until: now + PIN_PROMPT_MS });
      return 'Escribe tu *PIN de gestión*. Por seguridad, bórralo del chat después de enviarlo.';
    }

    if (s.stage === 'pin') {
      if (verifyPin(raw, pinHash)) {
        failures.delete(who);
        sessions.set(who, { stage: 'auth', until: now + SESSION_MS });
        return `PIN correcto. Sesión abierta por 10 minutos.\n\n${MENU}`;
      }
      const count = (lock?.count || 0) + 1;
      sessions.delete(who);
      if (count >= MAX_FAILURES) {
        failures.set(who, { count: 0, lockedUntil: now + LOCK_MS });
        return 'PIN incorrecto. Acceso bloqueado por 30 minutos.';
      }
      failures.set(who, { count, lockedUntil: 0 });
      return 'PIN incorrecto. Escribe *vendedor* para intentarlo de nuevo.';
    }

    s.until = now + SESSION_MS;
    if (/^(?:salir|cerrar)$/.test(t)) { sessions.delete(who); return 'Sesión de gestión cerrada.'; }
    if (/^(?:no|cancelar)$/.test(t) && s.pending) { s.pending = null; return 'Cambio cancelado. No se modificó nada.'; }
    if (/^(?:si|confirmo)$/.test(t)) {
      const p = s.pending;
      s.pending = null;
      if (!p || p.until <= now) return 'No hay un cambio pendiente de confirmar. Escribe de nuevo *cambiar* con los dos códigos.';
      try { return await executeReplacement(p, who, now); } catch (err) {
        console.warn('[WhatsApp Vendedor] Cambio no aplicado:', err.code || err.name);
        return 'No pude aplicar el cambio. No se modificó nada; inténtalo de nuevo en un momento.';
      }
    }
    try {
      if (/^(?:fichas )?activas$/.test(t)) return await listActive(now);
      const m = raw.toUpperCase().match(/^CAMBIAR\s+([A-Z0-9-]+)\s+(?:POR\s+)?([A-Z0-9-]+)$/);
      if (m) {
        const result = await prepareReplacement(m[1].replace(/-/g, ''), m[2].replace(/-/g, ''), now);
        s.pending = result.pending || null;
        return result.reply;
      }
    } catch (err) {
      console.warn('[WhatsApp Vendedor] Consulta no disponible:', err.code || err.name);
      return 'No pude consultar la información ahora. Inténtalo de nuevo en un momento.';
    }
    return MENU;
  }

  return { handle };
}

let _desk = null;
function handleSellerMessage(context) {
  _desk ||= createSellerDesk();
  return _desk.handle(context);
}

module.exports = { createSellerDesk, handleSellerMessage, hashPin, verifyPin, normalizePhone };
