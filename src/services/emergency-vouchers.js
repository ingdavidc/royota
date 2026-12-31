'use strict';
/**
 * Fichas de emergencia: el vendedor que se queda sin fichas impresas pide una por WhatsApp.
 *
 * - De a una y con un tope diario entre todos los vendedores (20; el administrador lo cambia desde WhatsApp y 0 las apaga).
 * - La ficha y la cuenta del día se guardan en la misma operación: el tope se respeta aunque dos la pidan a la vez.
 * - El código se entrega solo cuando el router confirmó que la recibió.
 * - Es una ficha normal de la caseta: la venta se registra al activarla. `pool_type: emergencia` evita que se venda en línea.
 * - Las que nadie activó se anulan después de medianoche: cada ficha ocupa memoria del router, que está casi llena.
 */
const { generateCode, CHARSETS } = require('./voucher-generator');

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const RETRIES = 4;
const WAIT_MS = 20_000;
const POOL = 'emergencia';
const CONFIG = 'emergency_vouchers/config';
let cleanedDay = '';

function defaultDeps() {
  const store = require('./firestore-store');
  const { getBogotaDateStr } = require('../utils/helpers');
  const { commitWrites, getDocumentResourceName, toFirestoreFields } = require('./firestore-client');
  return {
    getDoc: store.getDoc,
    runQuery: store.runQuery,
    plans: () => store.getPlansLive(),
    profileOf: store.resolveEffectiveProfileName,
    enqueue: store.enqueueMikrotikOp,
    dropOp: (id) => store.ackMikrotikOps({ opIds: [id] }),
    queued: store.hasQueuedOp,
    newCode: () => 'E' + generateCode(CHARSETS.full.chars, 6),
    day: (now) => getBogotaDateStr(new Date(now)),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    markLocalRevoked: (code) => {
      try { require('../database').getDb().prepare("UPDATE vouchers SET status = 'revoked' WHERE code = ?").run(code); } catch (_) { /* la caché local se reconstruye desde Firestore */ }
    },
    commit: async (writes) => {
      const res = await commitWrites(writes.map((w) => ({
        update: { name: getDocumentResourceName(w.path), fields: toFirestoreFields(w.fields) },
        ...(w.merge ? { updateMask: { fieldPaths: Object.keys(w.fields) } } : {}),
        currentDocument: w.updateTime ? { updateTime: w.updateTime } : { exists: false },
      })));
      if (res.ok) return true;
      if (res.status === 409 || res.status === 400 || res.status === 412) return false; // alguien escribió antes: se vuelve a leer
      throw new Error(`Firestore ${res.status}`);
    },
  };
}

const limitFrom = (doc) => (Number.isInteger(doc?.limit) && doc.limit >= 0 && doc.limit <= MAX_LIMIT ? doc.limit : DEFAULT_LIMIT);

/** Tope y fichas creadas hoy. */
async function usage(now = Date.now(), deps = defaultDeps()) {
  const [config, day] = await Promise.all([deps.getDoc('/' + CONFIG), deps.getDoc(`/emergency_vouchers/${deps.day(now)}`)]);
  return { limit: limitFrom(config), used: Number(day?.count || 0), day };
}

/** Planes que se pueden entregar, sin repetidos (el mismo criterio del portal) y solo con un perfil propio en el router. */
async function plansForSale(deps = defaultDeps()) {
  const same = (a, b) => a.name === b.name && a.duration === b.duration && Number(a.price) === Number(b.price);
  return ((await deps.plans()) || [])
    .filter((p) => Number(p.price) > 0 && /^[1-9]\d{0,5}[mhd]$/.test(p.duration || '') && ![undefined, '', 'default'].includes(deps.profileOf(p)))
    .filter((p, i, all) => !all.slice(i + 1).some((q) => same(p, q)));
}

/** Crea una ficha. Devuelve { code, used, limit } o { full: true, limit }. */
async function create({ plan, by, now = Date.now(), deps = defaultDeps() }) {
  const at = new Date(now).toISOString(), today = deps.day(now), profile = deps.profileOf(plan);
  for (let i = 0; i < RETRIES; i++) {
    const { limit, used, day } = await usage(now, deps);
    if (used >= limit) return { full: true, limit };
    const code = deps.newCode();
    const base = { plan_id: String(plan.id), plan_name: String(plan.name), duration: String(plan.duration), speed_limit: String(plan.speed_limit || '2M/3M'), shared_users: 1, profile_name: profile, created_at: at };
    const saved = await deps.commit([
      { path: `vouchers/${code}`, fields: { ...base, code, password: code, price: Number(plan.price), batch_id: 'EMERGENCIA', pool_type: POOL, emergency_day: today, issued_by: String(by || ''), status: 'available', is_sold: false, mikrotik_synced: false } },
      { path: `emergency_vouchers/${today}`, updateTime: day?._updateTime, fields: { count: used + 1, updated_at: at } },
      { path: `seller_actions/EMERGENCY_${code}`, fields: { action: 'emergency_voucher', new_code: code, plan_name: base.plan_name, price: Number(plan.price), seller_phone: String(by || ''), created_at: at } },
    ]);
    if (!saved) continue;
    await deps.enqueue({ ...base, op_id: `CREATE_${code}`, action: 'create_user', code, comment: 'Ficha emergencia', pool_type: POOL });
    return { code, used: used + 1, limit };
  }
  throw new Error('varias solicitudes a la vez');
}

/** Espera a que el router confirme la ficha. Mientras la orden sigue en la cola no gasta lecturas. */
async function waitReady(code, { ms = WAIT_MS, deps = defaultDeps() } = {}) {
  for (let left = ms; ; left -= 1000) {
    if (!deps.queued(`CREATE_${code}`)) {
      const v = await deps.getDoc(`/vouchers/${code}`);
      if (v?.mikrotik_synced === true) return true;
    }
    if (left <= 0) return false;
    await deps.sleep(1000);
  }
}

async function setLimit({ limit, by, now = Date.now(), deps = defaultDeps() }) {
  if (!Number.isInteger(limit) || limit < 0 || limit > MAX_LIMIT) throw new Error('tope no válido');
  const before = await deps.getDoc('/' + CONFIG);
  return deps.commit([{ path: CONFIG, updateTime: before?._updateTime, fields: { limit, updated_by: String(by || ''), updated_at: new Date(now).toISOString() } }]);
}

/** Anula las de días anteriores que nadie activó. Una consulta al día (y una por arranque). */
async function cancelUnused(now = Date.now(), deps = defaultDeps()) {
  const today = deps.day(now);
  if (cleanedDay === today) return 0;
  const equal = (field, value) => ({ fieldFilter: { field: { fieldPath: field }, op: 'EQUAL', value: { stringValue: value } } });
  const rows = await deps.runQuery({
    from: [{ collectionId: 'vouchers' }],
    where: { compositeFilter: { op: 'AND', filters: [equal('pool_type', POOL), equal('status', 'available')] } },
    limit: 200,
  });
  let done = 0, pending = 0;
  for (const v of rows) {
    if (!v.emergency_day || v.emergency_day >= today) continue;
    const code = v.code || v._id;
    // Con la versión leída: si alguien la activa en ese instante, no se toca.
    if (!await deps.commit([{ path: `vouchers/${code}`, merge: true, updateTime: v._updateTime, fields: { status: 'revoked', revoked_at: new Date(now).toISOString(), revoked_reason: 'emergencia_sin_usar' } }])) { pending++; continue; }
    if (deps.queued(`CREATE_${code}`)) await deps.dropOp(`CREATE_${code}`);
    await deps.enqueue({ op_id: `REMOVE_${code}`, action: 'remove_user', code });
    deps.markLocalRevoked(code);
    done++;
  }
  if (!pending) cleanedDay = today;
  return done;
}

module.exports = { usage, plansForSale, create, waitReady, setLimit, cancelUnused, DEFAULT_LIMIT, MAX_LIMIT };
