'use strict';

/**
 * Acceso del vendedor de caseta por WhatsApp.
 * - Solo números autorizados (SELLER_WHATSAPP_PHONES) y con PIN de gestión (SELLER_PIN_HASH, scrypt).
 * - Menú numerado: fichas activas, ventas de hoy, de la semana y del mes, cambio de ficha reclamada (con confirmación), estado de una ficha
 *   código con que se paga el consumo del restaurante y fichas de emergencia cuando se acaban las impresas.
 * - Los mensajes del vendedor nunca pasan por la IA. Al historial del panel (chat-history) llegan con el PIN y los códigos ocultos.
 * - Quien usa nombre de usuario en WhatsApp no muestra su número: se le reconoce por su identificador (LID). Primero se pregunta a WhatsApp
 *   el identificador de los números autorizados; si no coincide, el administrador (el primer número de la lista) lo autoriza con un código.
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
const PAIR_MS = 12 * 3600_000;
const MAX_PAIRS = 100;
const LOOKUP_EVERY_MS = 60_000;
const LOOKUP_WAIT_MS = 8_000;
const ACCESS_REFRESH_MS = 10 * 60_000;
const menuWith = (extra) => `*Menú de gestión* (responde con el número)\n1. Fichas activas\n2. Ventas\n3. Cambiar una ficha reclamada\n4. Estado de una ficha\n5. Código del restaurante\n6. Ficha de emergencia\n${extra}0. Salir`;
const MENU = menuWith('');
const ADMIN_MENU = menuWith('7. Vendedores\n');
const SELLERS_MENU = '*Vendedores* (responde con el número)\n1. Autorizar un WhatsApp nuevo\n2. Quitar un vendedor\n0. Volver al menú';
const SALES_MENU = '*Ventas* (responde con el número)\n1. Hoy\n2. Esta semana\n3. Este mes\n0. Volver al menú';
const NEXT = '\n\nResponde con otro número o *9* para ver el menú.';
// El dueño decidió (26 dic) que las compras en línea solo se ven en el panel: el menú muestra únicamente fichas en efectivo.
const PERIODS = { 1: ['hoy', 'Ventas de hoy'], 2: ['semana', 'Ventas de la semana'], 3: ['mes', 'Ventas del mes'] };
const STATUS_NEXT = '\n\nEscribe otro código para consultarlo, o *0* para volver al menú.';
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

const accessId = (lid) => crypto.createHash('sha256').update(`lid:${lid}`).digest('hex').slice(0, 40);
const cleanName = (name) => String(name || '').replace(/[*_~`\s]+/g, ' ').trim().slice(0, 30) || 'sin nombre';

function clock(iso) {
  return new Date(iso).toLocaleTimeString('es-CO', { timeZone: 'America/Bogota', hour: '2-digit', minute: '2-digit', hour12: false });
}

function moment(iso) {
  const at = new Date(iso);
  if (!iso || Number.isNaN(at.getTime())) return '';
  return `${at.toLocaleDateString('es-CO', { timeZone: 'America/Bogota', day: '2-digit', month: '2-digit' })} a las ${clock(at)}`;
}

function duration(ms) {
  const total = Math.max(1, Math.round(ms / 60_000)), h = Math.floor(total / 60), m = total % 60;
  return [h ? `${h} h` : '', m ? `${m} min` : ''].filter(Boolean).join(' ');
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
    listAccess: () => store.runQuery({ from: [{ collectionId: 'seller_access' }], limit: 50 }),
    meal: require('./meal-access'),
    emergency: require('./emergency-vouchers'),
    saveAccess: (id, fields) => store.setDoc(`/seller_access/${id}`, fields),
    removeAccess: (id) => store.deleteDoc(`/seller_access/${id}`),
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

function createSellerDesk({ phones = process.env.SELLER_WHATSAPP_PHONES, pinHash = process.env.SELLER_PIN_HASH, deps, lookupLids = async () => [], notify = async () => {} } = {}) {
  const list = String(phones || '').split(',').map(normalizePhone).filter((p) => p.length >= 10);
  const allowed = new Set(list);
  const admin = list[0] || '';
  const sessions = new Map();
  const failures = new Map();
  const phoneByLid = new Map();
  const pairs = new Map(); // código -> { key, lid, name, until }
  const waiting = new Map(); // vendedor -> ficha de emergencia creada que el router aún no confirma
  let access = null, accessAt = 0, lookedAt = 0;
  let _deps = deps;
  const d = () => (_deps ||= defaultDeps());

  /** WhatsApp autorizados con código (colección seller_access). */
  async function accessList(now) {
    if (access && now - accessAt < ACCESS_REFRESH_MS) return access;
    try { access = new Map((await d().listAccess()).map((x) => [x._id, x])); accessAt = now; } catch (err) { if (!access) throw err; }
    return access;
  }

  /** ¿Tiene permiso alguien que no muestra su número? Si es uno de los números de la lista, lo deja recordado en phoneByLid. */
  async function knownLid(lid, now) {
    if (!lid) return false;
    if (now - lookedAt >= LOOKUP_EVERY_MS) {
      lookedAt = now;
      let timer;
      const limit = new Promise((_, no) => { timer = setTimeout(() => no(new Error('sin respuesta')), LOOKUP_WAIT_MS); });
      try {
        for (const x of (await Promise.race([lookupLids(list), limit])) || []) if (x.lid && allowed.has(normalizePhone(x.phone))) phoneByLid.set(x.lid, normalizePhone(x.phone));
      } catch (err) { console.warn('[WhatsApp Vendedor] No se pudo consultar el identificador de los autorizados:', err.message); } finally { clearTimeout(timer); }
    }
    return phoneByLid.has(lid) || (await accessList(now)).has(accessId(lid));
  }

  function pairOf(key, now) {
    for (const [code, p] of pairs) { if (p.until <= now) pairs.delete(code); else if (p.key === key) return code; }
    return '';
  }

  /** Código para que el administrador autorice este WhatsApp. */
  function pairingReply({ key, lid, name }, now) {
    let code = pairOf(key, now);
    if (!code) {
      if (!lid || pairs.size >= MAX_PAIRS) return null;
      do { code = String(crypto.randomInt(1000, 10000)); } while (pairs.has(code));
      pairs.set(code, { key, lid, name: cleanName(name), until: now + PAIR_MS });
    }
    return `Este WhatsApp todavía no tiene permiso para el menú de ventas.\n\nDile este código al administrador: *${code}*. Cuando te autorice, vuelve a escribir *vendedor*.\n\nSi lo que buscas es una ficha de internet, escríbeme *comprar*.`;
  }

  /** Opción 7 del menú, solo para el administrador. */
  async function manageSellers(s, { raw, t }, now) {
    const back = () => { s.step = 'sellers'; s.pair = null; s.options = null; return SELLERS_MENU; };
    const no = /^(?:0|2|no|cancelar|volver)$/.test(t);
    if (s.step === 'sellers') {
      if (/^(?:0|volver)$/.test(t)) { s.step = null; return ADMIN_MENU; }
      if (t === '1') { s.step = 'pair'; return 'Pídele a esa persona que me escriba *vendedor*. Le saldrá un código de 4 números: escríbelo aquí (o *0* para cancelar).'; }
      if (t !== '2') return SELLERS_MENU;
      s.options = [...(await accessList(now)).values()].slice(0, 20);
      if (!s.options.length) return `No hay vendedores autorizados con código. Los números fijos se cambian en Render.\n\n${SELLERS_MENU}`;
      s.step = 'unpair';
      return `¿A quién le quitas el permiso? Responde con el número (o *0* para cancelar).\n${s.options.map((x, i) => `${i + 1}. ${x.name}`).join('\n')}`;
    }
    if (s.step === 'unpair') {
      if (t === '0') return back();
      const chosen = s.options[Number(t) - 1];
      if (!chosen) return 'Responde con uno de los números de la lista o *0* para cancelar.';
      await d().removeAccess(chosen._id);
      access?.delete(chosen._id);
      for (const key of sessions.keys()) if (key.startsWith('lid:') && accessId(key.slice(4)) === chosen._id) sessions.delete(key);
      return `Listo: *${chosen.name}* ya no puede entrar.\n\n${back()}`;
    }
    if (s.step === 'pair') {
      if (t === '0' || t === 'cancelar') return back();
      const p = pairs.get(raw.replace(/\D/g, ''));
      if (!p || p.until <= now) return 'Ese código no existe o ya venció. Pídele que escriba *vendedor* otra vez y dame el código que le salga (o *0* para cancelar).';
      s.pair = p; s.step = 'pair-confirm';
      return `Ese código es del WhatsApp con nombre *${p.name}*. Podrá ver las ventas y cambiar fichas con el PIN.\n\n1. Sí, autorizar\n2. No, cancelar`;
    }
    if (no) return back();
    if (!/^(?:1|si|confirmo)$/.test(t)) return 'Responde *1* para autorizar o *2* para cancelar.';
    const p = s.pair, id = accessId(p.lid), fields = { name: p.name, added_by: admin, added_at: new Date(now).toISOString() };
    await d().saveAccess(id, fields);
    if (access) access.set(id, { _id: id, ...fields });
    pairs.delete(pairOf(p.key, now));
    return `Listo: *${p.name}* ya puede entrar. Dile que escriba *vendedor* y después el PIN.\n\n${back()}`;
  }

  /** Opción 5: ver y cambiar el código impreso junto al QR del restaurante. */
  async function mealCode(s, { raw, t, by }, now) {
    const { meal } = d(), out = (text) => { s.step = null; s.mealCode = null; return `${text}${NEXT}`; };
    if (!meal.mealEnabled()) return out('El acceso del restaurante está apagado. Lo activa el administrador en Render.');
    if (!s.step) {
      const code = await meal.currentMealCode();
      s.step = 'meal';
      return `Código actual del restaurante: *${code}*\n\nPara cambiarlo, escribe el código nuevo de 4 números (o *0* para dejarlo igual).`;
    }
    if (/^(?:0|no|cancelar|volver)$/.test(t) || (s.step === 'meal-confirm' && t === '2')) return out('El código no cambió.');
    if (s.step === 'meal') {
      const code = raw.replace(/\s/g, '');
      if (!/^\d{4}$/.test(code)) return 'Debe tener 4 números, por ejemplo 5830. Escríbelo otra vez o *0* para dejarlo igual.';
      if (code === await meal.currentMealCode()) return out('Ese ya es el código actual. No cambió nada.');
      s.mealCode = code; s.step = 'meal-confirm';
      return `El código nuevo será *${code}*. El anterior dejará de servir enseguida, así que hay que cambiarlo en la hoja del QR.\n\n1. Sí, cambiar\n2. No, cancelar`;
    }
    if (!/^(?:1|si|confirmo)$/.test(t)) return 'Responde *1* para cambiarlo o *2* para cancelar.';
    const code = s.mealCode;
    if (!await meal.changeMealCode({ code, by, now })) return out('Otra persona lo cambió al mismo tiempo. Entra otra vez a *5* para ver cuál quedó.');
    return out(`Listo. El código del restaurante ahora es *${code}*. Escríbelo en la hoja del QR.`);
  }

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

  /** Estado de una ficha. No dice cómo se pagó: el vendedor no ve las compras en línea. */
  async function voucherStatus(input, now) {
    const typed = input.toUpperCase().replace(/\s/g, ''), plain = typed.replace(/-/g, '');
    if (!CODE_RE.test(plain)) return 'Ese código no es válido. Escríbelo tal como aparece en la ficha.';
    let v = await d().getDoc(`/vouchers/${encodeURIComponent(plain)}`);
    if (!v && /^[A-Z0-9]+(?:-[A-Z0-9]+)+$/.test(typed)) v = await d().getDoc(`/vouchers/${encodeURIComponent(typed)}`);
    if (!v) return `No encontré la ficha *${plain}*. Revisa que el código esté bien escrito.`;
    const title = `Ficha *${v.code || v._id}* · ${v.plan_name || 'WiFi'}\n`;
    const started = moment(v.activated_at), ends = moment(v.expires_at);
    const history = `${started ? `\nActivada: ${started}` : '\nNunca se activó.'}`;
    if (v.status === 'revoked') return `${title}🚫 *Anulada*${moment(v.revoked_at) ? ` el ${moment(v.revoked_at)}` : ''}. Ya no sirve.${v.replaced_by_code ? `\nSe cambió por la ficha *${v.replaced_by_code}*.` : ''}${history}`;
    if (v.status === 'expired' || (v.status === 'active' && d().isExpired(v, now))) {
      return `${title}⛔ *Vencida*. Ya no sirve.${history}${ends || moment(v.expired_at) ? `\nVenció: ${ends || moment(v.expired_at)}` : ''}`;
    }
    const warning = await routerWarning(now);
    if (v.status === 'active') {
      return `${title}🟢 *En uso*${ends ? `: le quedan ${duration(Date.parse(v.expires_at) - now)}` : ''}.${history}${ends ? `\nVence: ${ends}` : ''}\nEl tiempo corre aunque el celular esté apagado, y solo sirve en el celular que la activó.${warning}`;
    }
    if (v.status === 'available' || v.status === 'sold') {
      if (v.mikrotik_synced === false) return `${title}⏳ *Todavía no está lista*: el router aún no confirma que la recibió. Consulta otra vez en unos minutos.${warning}`;
      return `${title}✅ *Lista para activar*. Nadie la ha usado.${warning}`;
    }
    return `${title}No se puede usar en este momento (estado: ${v.status || 'desconocido'}). Consulta al administrador.`;
  }

  /** Opción 6: una ficha para vender cuando se acaban las impresas. */
  async function emergency(s, { raw, t, who, by, isAdmin }, now) {
    const { emergency: em } = d(), out = (text) => { s.step = null; s.em = null; return `${text}${NEXT}`; };
    const day = new Date(now - 5 * 3600_000).toISOString().slice(0, 10);

    const deliver = async (w) => {
      if (w.busy) return 'Todavía la estoy preparando. Espera unos segundos.';
      w.busy = true;
      let ready;
      try { ready = await em.waitReady(w.code); } finally { w.busy = false; }
      if (!ready) {
        s.step = 'em-wait'; s.em = null;
        return 'El router todavía no confirma la ficha. *No cobres aún*: el código te lo doy cuando ya funcione.\n\n1. Revisar otra vez\n0. Volver al menú';
      }
      waiting.delete(who);
      return out(`✅ Ficha lista\n\nCódigo: *${w.code}*\nPlan: ${w.plan}\nCobra: *${money.format(w.price)}*\n\nEscríbela en un papel para el cliente. Sirve *solo hoy*. La venta se registra cuando la active.\nFichas de emergencia de hoy: ${w.used} de ${w.limit}.`);
    };

    const held = waiting.get(who);
    if (held && held.day !== day) waiting.delete(who); // la anula la limpieza de medianoche
    else if (held && (!s.step || s.step === 'em-wait')) {
      if (s.step && /^(?:0|no|volver|cancelar)$/.test(t)) return out('Queda pendiente. Entra otra vez a *6* para pedir el código.');
      if (s.step && t !== '1') return 'Responde *1* para revisar otra vez o *0* para volver.';
      return deliver(held);
    }

    if (!s.step || s.step === 'em-wait') {
      const { limit, used } = await em.usage(now);
      const cap = isAdmin ? `\n\nTope diario: ${limit}. Para cambiarlo escribe, por ejemplo, *tope 30* (0 las apaga).` : '';
      s.em = { options: [] };
      if (used >= limit) {
        const text = limit ? `Ya se crearon las ${limit} fichas de emergencia de hoy.` : 'Las fichas de emergencia están apagadas.';
        if (!isAdmin) return out(`${text} Habla con el administrador.`);
        s.step = 'em';
        return `${text}${cap}\n\n0. Volver al menú`;
      }
      s.em.options = (await em.plansForSale()).slice(0, 8);
      if (!s.em.options.length) return out('No pude ver los planes en este momento. Inténtalo de nuevo en unos minutos.');
      s.step = 'em';
      return `*Ficha de emergencia* (solo si no quedan impresas)\nHoy van ${used} de ${limit}. ¿De qué plan?\n\n${s.em.options.map((p, i) => `${i + 1}. ${p.name} · ${money.format(p.price)}`).join('\n')}\n0. Volver al menú${cap}`;
    }

    if (/^(?:0|no|cancelar|volver)$/.test(t) || (s.step === 'em-confirm' && t === '2')) return out('No se creó ninguna ficha.');

    if (s.step === 'em') {
      const cap = /^tope\s+(\d{1,3})$/.exec(t);
      if (cap && isAdmin) {
        const limit = Number(cap[1]);
        if (limit > em.MAX_LIMIT) return `El tope más alto es ${em.MAX_LIMIT}, para no llenar la memoria del router. Escribe otro o *0* para volver.`;
        return out(await em.setLimit({ limit, by, now }) ? `Listo. El tope quedó en *${limit}* fichas de emergencia al día.` : 'No quedó guardado. Inténtalo de nuevo.');
      }
      const plan = /^\d$/.test(t) ? s.em.options[Number(t) - 1] : null;
      if (!plan) return s.em.options.length ? 'Responde con el número del plan o *0* para volver.' : 'Responde *0* para volver.';
      s.em = { options: s.em.options, plan, until: now + CONFIRM_MS }; s.step = 'em-confirm';
      return `Vas a crear *una* ficha de *${plan.name}*. Debes cobrar *${money.format(plan.price)}*.\n\n1. Sí, crear\n2. No, cancelar`;
    }

    if (!/^(?:1|si|confirmo)$/.test(t)) return 'Responde *1* para crearla o *2* para cancelar.';
    const { plan, until } = s.em;
    s.step = null; s.em = null; // un segundo «1» no crea otra
    if (until <= now) return out('La confirmación venció. No se creó ninguna ficha.');
    if (await routerWarning(now)) return out('El router no se está reportando, así que una ficha nueva no funcionaría. No creé nada. Avísale al administrador.');
    const made = await em.create({ plan, by, now });
    if (made.full) return out(`Ya se crearon las ${made.limit} fichas de emergencia de hoy. Habla con el administrador.`);
    const w = { code: made.code, plan: plan.name, price: plan.price, used: made.used, limit: made.limit, day };
    waiting.set(who, w);
    if (!isAdmin) Promise.resolve(notify(admin, `🎟️ Ficha de emergencia creada: *${plan.name}* (${money.format(plan.price)}).\nLa pidió: ${by}\nHoy van ${made.used} de ${made.limit}.`)).catch((err) => console.warn('[WhatsApp Vendedor] No se pudo avisar al administrador:', err.message));
    return deliver(w);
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
    const sales = history.filtrar([...found.values()], r, 'presencial');
    const total = sales.reduce((n, sale) => n + (Number(sale.amount) || 0), 0);
    const day = (iso) => `${iso.slice(8)}/${iso.slice(5, 7)}`;
    const range = r.desde === r.hasta ? day(r.desde) : `${day(r.desde)} al ${day(r.hasta)}`;
    return `*${title}* (${range})\nFichas en efectivo: *${sales.length}* · *${money.format(total)}*`;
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
  async function handle({ phone, lid = '', name = '', text, now = Date.now() }) {
    if (!pinHash || !list.length) return null;
    const raw = String(text || '').trim();
    const t = raw.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ');
    const isEntry = /^(?:vendedor|gestion|caseta)$/.test(t);
    let number = normalizePhone(phone) || phoneByLid.get(lid) || '';
    let who = number || (lid ? `lid:${lid}` : '');
    if (!who) return null;
    if (!allowed.has(number)) {
      who = lid ? `lid:${lid}` : who;
      if (!sessions.has(who)) {
        // El PIN o el código que escriba quien espera permiso tampoco pasan por la IA.
        if (pairOf(who, now) && /^\d{4,8}$/.test(raw.replace(/[\s-]/g, ''))) return 'Todavía no tienes permiso, así que no me escribas el PIN. Dale al administrador el código que te mostré y luego escribe *vendedor*.';
        if (!isEntry || t === 'caseta') return null; // «caseta» también la escriben los clientes
        try {
          if (!await knownLid(lid, now)) return pairingReply({ key: who, lid, name }, now);
        } catch (err) {
          console.warn('[WhatsApp Vendedor] Permisos no disponibles:', err.code || err.name);
          return 'No puedo revisar los permisos en este momento. Inténtalo de nuevo en unos minutos.';
        }
        if (phoneByLid.has(lid)) { number = phoneByLid.get(lid); who = number; }
      }
    }
    const isAdmin = number === admin;
    const menu = isAdmin ? ADMIN_MENU : MENU;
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
        return `PIN correcto. Sesión abierta por 10 minutos.\n\n${menu}`;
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
    const cancel = () => { s.step = null; s.oldCode = null; s.pending = null; s.pair = null; s.options = null; s.mealCode = null; s.em = null; };

    if (/^(?:0|salir|cerrar)$/.test(t) && !s.step) { sessions.delete(who); return 'Sesión de gestión cerrada.'; }
    if (/^(?:9|menu)$/.test(t) && s.step !== 'unpair') { cancel(); return menu; }

    if (isAdmin && /^(?:sellers|pair|pair-confirm|unpair)$/.test(s.step || '')) {
      try { return await manageSellers(s, { raw, t }, now); } catch (err) {
        console.warn('[WhatsApp Vendedor] Permisos no disponibles:', err.code || err.name);
        cancel();
        return `No pude cambiar los permisos ahora. Inténtalo de nuevo en unos minutos.${NEXT}`;
      }
    }

    if (/^meal/.test(s.step || '') || (!s.step && /^(?:5|codigo|restaurante)$/.test(t))) {
      try { return await mealCode(s, { raw, t, by: number || `${access?.get(accessId(lid))?.name || ''} (${who})`.trim() }, now); } catch (err) {
        console.warn('[WhatsApp Vendedor] Código del restaurante no disponible:', err.code || err.name);
        cancel();
        return `No pude consultar o cambiar el código ahora. Entra otra vez a *5* en un momento para ver cuál quedó.${NEXT}`;
      }
    }

    if (/^em/.test(s.step || '') || (!s.step && /^(?:6|emergencia)$/.test(t))) {
      try { return await emergency(s, { raw, t, who, isAdmin, by: number || `${access?.get(accessId(lid))?.name || ''} (${who})`.trim() }, now); } catch (err) {
        console.warn('[WhatsApp Vendedor] Ficha de emergencia no disponible:', err.code || err.message);
        cancel();
        return `No pude completar la solicitud. Si alcanzaste a confirmar, entra otra vez a *6* para revisar.${NEXT}`;
      }
    }

    // Submenú de ventas.
    if (s.step === 'sales') {
      if (/^(?:0|volver)$/.test(t)) { s.step = null; return menu; }
      if (!PERIODS[t]) return SALES_MENU;
      try { return `${await salesSummary(PERIODS[t][0], PERIODS[t][1], now)}${SALES_NEXT}`; } catch (err) {
        console.warn('[WhatsApp Vendedor] Ventas no disponibles:', err.code || err.name);
        return `No pude consultar las ventas ahora. Inténtalo de nuevo en un momento.${SALES_NEXT}`;
      }
    }

    // Estado de una ficha: se pueden consultar varias seguidas.
    if (s.step === 'status') {
      if (/^(?:0|no|cancelar|volver|salir)$/.test(t)) { s.step = null; return menu; }
      try { return `${await voucherStatus(raw, now)}${STATUS_NEXT}`; } catch (err) {
        console.warn('[WhatsApp Vendedor] Estado no disponible:', err.code || err.name);
        return `No pude consultar la ficha ahora. Inténtalo de nuevo en un momento.${STATUS_NEXT}`;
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
      try { return `${await executeReplacement(p, number || `${access?.get(accessId(lid))?.name || ''} (${who})`.trim(), now)}${NEXT}`; } catch (err) {
        console.warn('[WhatsApp Vendedor] Cambio no aplicado:', err.code || err.name);
        return `No pude aplicar el cambio. No se modificó nada; inténtalo de nuevo en un momento.${NEXT}`;
      }
    }

    try {
      if (/^(?:1|(?:fichas )?activas)$/.test(t)) return `${await listActive(now)}${NEXT}`;
      if (/^(?:2|ventas)$/.test(t)) { s.step = 'sales'; return SALES_MENU; }
      if (/^(?:4|estado)$/.test(t)) { s.step = 'status'; return 'Escribe el código de la ficha que quieres consultar (o *0* para volver).'; }
      const asked = raw.match(/^estado\s+(.+)$/i);
      if (asked) return `${await voucherStatus(asked[1], now)}${NEXT}`;
      if (isAdmin && /^(?:7|vendedores)$/.test(t)) { s.step = 'sellers'; return SELLERS_MENU; }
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
    return menu;
  }

  /** Para el historial: si quien escribe es vendedor y si el bot está esperando su PIN. No consulta la base. */
  function inspect({ phone, lid = '' }) {
    const number = normalizePhone(phone) || phoneByLid.get(lid) || '';
    const seller = Boolean(pinHash && (allowed.has(number) || (lid && (phoneByLid.has(lid) || access?.has(accessId(lid))))));
    return { seller, pin: [number, `lid:${lid}`].some((w) => sessions.get(w)?.stage === 'pin') };
  }

  return { handle, inspect };
}

let _desk = null, _deskReady = false; // inspectSeller puede llegar antes que el primer mensaje
function handleSellerMessage({ lookupLids, notify, ...context }) {
  if (!_desk || !_deskReady) { _desk = createSellerDesk({ lookupLids, notify }); _deskReady = true; }
  return _desk.handle(context);
}

const inspectSeller = (who) => { _desk ||= createSellerDesk(); return _desk.inspect(who); };

module.exports = { createSellerDesk, handleSellerMessage, inspectSeller, hashPin, verifyPin, normalizePhone };
