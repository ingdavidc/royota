'use strict';

/**
 * Acceso del vendedor de caseta por WhatsApp.
 * - Solo números autorizados (SELLER_WHATSAPP_PHONES) y con PIN de gestión (SELLER_PIN_HASH, scrypt).
 * - Menú numerado: fichas activas, ventas de hoy, de la semana y del mes, y cambio de ficha reclamada (con confirmación).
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
const MAX_SALES = 500;
const MENU = '*Menú de gestión* (responde con el número)\n1. Fichas activas\n2. Ventas\n3. Cambiar una ficha reclamada\n0. Salir';
const SALES_MENU = '*Ventas* (responde con el número)\n1. Hoy\n2. Esta semana\n3. Este mes\n0. Volver al menú';
const NEXT = '\n\nResponde con otro número o *9* para ver el menú.';
const PERIODS = { 1: ['hoy', 'Ventas de hoy'], 2: ['semana', 'Ventas de la semana'], 3: ['mes', 'Ventas del mes'] };
const SALES_NEXT = '\n\nResponde *1*, *2* o *3* para otro periodo, o *0* para volver al menú.';
const money = { format: function (n) { n = Math.round(Number(n) || 0); return (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('es-CO'); } };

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

function salesFilter(key, op, value) {
  return { fieldFilter: { field: { fieldPath: key }, op, value } };
}

function between(key, from, to) {
  return { compositeFilter: { op: 'AND', filters: [salesFilter(key, 'GREATER_THAN_OR_EQUAL', from), salesFilter(key, 'LESS_THAN', to)] } };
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

  async function salesSummary(period, title, now) {
    const history = require('../../public/js/sales-history');
    const r = history.rango(period, {}, new Date(now));
    const start = new Date(`${r.desde}T05:00:00Z`);
    const end = new Date(Date.parse(`${r.hasta}T05:00:00Z`) + 86_400_000);
    const nextDay = end.toISOString().slice(0, 10);
    const base = {
      from: [{ collectionId: 'sales' }],
      select: { fields: ['date', 'created_at', 'amount', 'payment_method', 'seller_id'].map((fieldPath) => ({ fieldPath })) },
      limit: MAX_SALES + 1,
    };
    const filters = [
      between('date', { stringValue: r.desde }, { stringValue: nextDay }),
      between('created_at', { stringValue: start.toISOString() }, { stringValue: end.toISOString() }),
      between('created_at', { timestampValue: start.toISOString() }, { timestampValue: end.toISOString() }),
    ];
    const found = new Map();
    for (const where of filters) {
      const rows = await d().runQuery({ ...base, where });
      if (rows.length > MAX_SALES) return `Hay demasiadas ventas en este periodo para mostrarlas aquí. Consulta el panel.`;
      for (const row of rows) if (row?._id) found.set(row._id, row);
    }
    const sales = history.filtrar([...found.values()], r, 'todos');
    const totals = Object.fromEntries(Object.keys(history.CANALES).map((k) => [k, { count: 0, amount: 0 }]));
    for (const sale of sales) {
      const bucket = totals[history.canalDeVenta(sale)];
      bucket.count += 1;
      bucket.amount += Number(sale.amount) || 0;
    }
    const total = sales.reduce((n, sale) => n + (Number(sale.amount) || 0), 0);
    const day = (iso) => `${iso.slice(8)}/${iso.slice(5, 7)}`;
    const range = r.desde === r.hasta ? day(r.desde) : `${day(r.desde)} al ${day(r.hasta)}`;
    const lines = Object.entries(totals).filter(([, v]) => v.count).map(([k, v]) => `• ${history.CANALES[k]}: ${v.count} · ${money.format(v.amount)}`);
    return `*${title}* (${range})\nTotal: *${sales.length}* ventas · *${money.format(total)}*${lines.length ? `\n${lines.join('\n')}` : ''}`;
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
      reply: `Vas a *anular ${oldCode}* y entregar *${newCode}* (${oldV.plan_name || newV.plan_name || 'mismo plan'}). ${saleText}\n\n1. Sí, confirmar\n2. No, cancelar`,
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
    const code = raw.toUpperCase().replace(/[\s-]/g, '');
    const cancel = () => { s.step = null; s.oldCode = null; s.pending = null; };

    if (/^(?:0|salir|cerrar)$/.test(t) && !s.step) { sessions.delete(who); return 'Sesión de gestión cerrada.'; }
    if (/^(?:9|menu)$/.test(t)) { cancel(); return MENU; }

    // Submenú de ventas.
    if (s.step === 'sales') {
      if (/^(?:0|volver)$/.test(t)) { s.step = null; return MENU; }
      if (!PERIODS[t]) return SALES_MENU;
      try { return `${await salesSummary(PERIODS[t][0], PERIODS[t][1], now)}${SALES_NEXT}`; } catch (err) {
        console.warn('[WhatsApp Vendedor] Ventas no disponibles:', err.code || err.name);
        return `No pude consultar las ventas ahora. Inténtalo de nuevo en un momento.${SALES_NEXT}`;
      }
    }

    // Pasos del cambio de ficha.
    if (s.step === 'old') {
      if (/^(?:0|no|cancelar)$/.test(t)) { cancel(); return `Cambio cancelado.${NEXT}`; }
      if (!CODE_RE.test(code)) return 'Ese código no es válido. Escribe el código de la *ficha reclamada* o *0* para cancelar.';
      s.oldCode = code; s.step = 'new';
      return `Ficha reclamada: *${code}*.\nAhora escribe el código de la *ficha nueva* que vas a entregar (o *0* para cancelar).`;
    }
    if (s.step === 'new') {
      if (/^(?:0|no|cancelar)$/.test(t)) { cancel(); return `Cambio cancelado.${NEXT}`; }
      if (!CODE_RE.test(code)) return 'Ese código no es válido. Escribe el código de la *ficha nueva* o *0* para cancelar.';
      try {
        const result = await prepareReplacement(s.oldCode, code, now);
        s.step = result.pending ? 'confirm' : null;
        s.pending = result.pending || null;
        return result.pending ? result.reply : `${result.reply}${NEXT}`;
      } catch (err) {
        console.warn('[WhatsApp Vendedor] Consulta no disponible:', err.code || err.name);
        cancel();
        return `No pude consultar las fichas ahora. No se modificó nada.${NEXT}`;
      }
    }
    if (s.step === 'confirm' || (s.pending && /^(?:si|confirmo|no|cancelar)$/.test(t))) {
      const p = s.pending;
      if (/^(?:2|no|cancelar|0)$/.test(t)) { cancel(); return `Cambio cancelado. No se modificó nada.${NEXT}`; }
      if (!/^(?:1|si|confirmo)$/.test(t)) return 'Responde *1* para confirmar o *2* para cancelar.';
      cancel();
      if (!p || p.until <= now) return `La confirmación venció. No se modificó nada.${NEXT}`;
      try { return `${await executeReplacement(p, who, now)}${NEXT}`; } catch (err) {
        console.warn('[WhatsApp Vendedor] Cambio no aplicado:', err.code || err.name);
        return `No pude aplicar el cambio. No se modificó nada; inténtalo de nuevo en un momento.${NEXT}`;
      }
    }

    try {
      if (/^(?:1|(?:fichas )?activas)$/.test(t)) return `${await listActive(now)}${NEXT}`;
      if (/^(?:2|ventas)$/.test(t)) { s.step = 'sales'; return SALES_MENU; }
      if (t === '3') { s.step = 'old'; return 'Escribe el código de la *ficha reclamada* (o *0* para cancelar).'; }
      const m = raw.toUpperCase().match(/^CAMBIAR\s+([A-Z0-9-]+)\s+(?:POR\s+)?([A-Z0-9-]+)$/);
      if (m) {
        const result = await prepareReplacement(m[1].replace(/-/g, ''), m[2].replace(/-/g, ''), now);
        s.step = result.pending ? 'confirm' : null;
        s.pending = result.pending || null;
        return result.pending ? result.reply : `${result.reply}${NEXT}`;
      }
    } catch (err) {
      console.warn('[WhatsApp Vendedor] Consulta no disponible:', err.code || err.name);
      return `No pude consultar la información ahora. Inténtalo de nuevo en un momento.${NEXT}`;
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
