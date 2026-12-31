'use strict';
/**
 * Pagar el consumo del restaurante sin comprar una ficha.
 *
 * El QR del restaurante conecta el celular al WiFi y el portal se abre solo. Con el código impreso junto al QR, el celular recibe el mismo acceso
 * limitado de la compra en línea (perfil `royota-checkout`: sin WhatsApp, redes sociales, video ni juegos), pero de 3 minutos.
 * Límites, por día de Colombia: 2 intentos por celular, aparte de los de compra en línea, y un tope para todo el restaurante.
 * No crea ventas ni fichas y no cambia la configuración del router.
 *
 * Solo existe si en Render está MEAL_ACCESS_CODE (4 o 5 números); borrarla apaga el servicio. El vendedor puede poner otro código desde WhatsApp:
 * se guarda en `meal_config/current` (cerrado al público en firestore.rules) y manda sobre el de Render hasta que alguien cambie el de Render.
 */
const crypto = require('node:crypto');

const MEAL_SECONDS = 180;
const ENTER_MARGIN_MS = 60_000; // para que el router reciba el acceso y el celular entre
const MAX_ATTEMPTS = 2;
const DAILY_MAX = 60;
const RETRIES = 5;

const envCode = () => (/^\d{4,5}$/.test(String(process.env.MEAL_ACCESS_CODE || '').trim()) ? process.env.MEAL_ACCESS_CODE.trim() : '');
const mealEnabled = () => Boolean(envCode());
const dailyMax = () => Math.max(1, parseInt(process.env.MEAL_ACCESS_DAILY_MAX, 10) || DAILY_MAX);

const hash = (x) => crypto.createHash('sha256').update(x).digest();
const envMark = () => hash('render:' + envCode()).toString('hex').slice(0, 16);
const CONFIG = 'meal_config/current';
let saved = null; // lo guardado en la base; una sola lectura por arranque, porque solo este servidor lo cambia

async function currentMealCode(deps = defaultDeps()) {
  if (!mealEnabled()) return '';
  saved ||= (await deps.getDoc('/' + CONFIG)) || {};
  return saved.env_mark === envMark() && /^\d{4,5}$/.test(saved.code || '') ? saved.code : envCode();
}

async function validCode(input, deps) {
  const typed = typeof input === 'string' ? input.trim() : '';
  if (!mealEnabled() || !/^\d{4,5}$/.test(typed)) return false;
  return crypto.timingSafeEqual(hash(typed), hash(await currentMealCode(deps)));
}

/** Cambia el código. El anterior deja de servir enseguida; quien ya entró termina sus 3 minutos. */
async function changeMealCode({ code, by, now = Date.now(), deps = defaultDeps() }) {
  if (!mealEnabled() || !/^\d{4,5}$/.test(code)) throw new Error('código no válido');
  const at = new Date(now).toISOString(), before = await deps.getDoc('/' + CONFIG);
  const fields = { code, env_mark: envMark(), updated_at: at, updated_by: String(by || '') };
  const ok = await deps.commit([
    { path: CONFIG, updateTime: before?._updateTime, fields },
    { path: `seller_actions/MEAL_CODE_${now}`, fields: { action: 'change_meal_code', seller_phone: fields.updated_by, created_at: at } },
  ]);
  if (!ok) { saved = null; return false; }
  saved = fields;
  return true;
}

function defaultDeps() {
  const store = require('./firestore-store');
  const { getBogotaDateStr } = require('../utils/helpers');
  const { commitWrites, getDocumentResourceName, toFirestoreFields } = require('./firestore-client');
  return {
    getDoc: store.getDoc,
    enqueue: store.enqueueMikrotikOp,
    queued: store.hasQueuedOp,
    newCode: () => store.generateRandomCode('P', 10),
    day: (now) => getBogotaDateStr(new Date(now)),
    commit: async (writes) => {
      const res = await commitWrites(writes.map((w) => ({
        update: { name: getDocumentResourceName(w.path), fields: toFirestoreFields(w.fields) },
        currentDocument: w.updateTime ? { updateTime: w.updateTime } : { exists: false },
      })));
      if (res.ok) return true;
      if (res.status === 409 || res.status === 400 || res.status === 412) return false; // alguien escribió antes: se vuelve a leer
      throw new Error(`Firestore ${res.status}`);
    },
  };
}

/** Pide (o continúa) el acceso de un celular. La misma petición se puede repetir: mientras esté vigente devuelve el mismo acceso. */
async function requestMealAccess({ mac, now = Date.now(), deps = defaultDeps() }) {
  const path = `meal_access/${mac}`, today = deps.day(now);
  for (let i = 0; i < RETRIES; i++) {
    const mine = await deps.getDoc(`/meal_access/${encodeURIComponent(mac)}`);
    const used = mine?.last_date === today ? Number(mine.attempts || 0) : 0;
    if (mine && Date.parse(mine.deadline_at) > now) return deliver(mine, mac, deps);
    if (used >= MAX_ATTEMPTS) return { status: 403, reason: 'MEAL_LIMIT', error: 'Este celular ya usó sus 2 accesos de hoy para pagar en el restaurante.' };

    const trial = await deps.getDoc(`/wa_trials/${encodeURIComponent(mac)}`);
    if (trial?.temp_code && Date.parse(trial.temp_expires_at || trial.pending_deadline_at) > now && !(await deps.getDoc('/payment_pass_pool/' + trial.temp_code))?.ended_at) {
      return { status: 409, reason: 'PAYMENT_IN_PROGRESS', error: 'Este celular tiene una compra de ficha en curso. Intenta de nuevo en unos minutos.' };
    }
    const dayPath = `meal_days/${today}`, total = await deps.getDoc('/' + dayPath), count = Number(total?.count || 0);
    if (count >= dailyMax()) return { status: 429, reason: 'MEAL_DAILY_CAP', error: 'Se terminaron los accesos de hoy para pagar en el restaurante. Pregunta en la caja.' };

    const at = new Date(now).toISOString(), code = deps.newCode();
    const next = { attempts: used + 1, last_date: today, last_attempt_at: at, temp_code: code, deadline_at: new Date(now + MEAL_SECONDS * 1000 + ENTER_MARGIN_MS).toISOString() };
    const saved = await deps.commit([
      { path, updateTime: mine?._updateTime, fields: next },
      { path: dayPath, updateTime: total?._updateTime, fields: { count: count + 1, updated_at: at } },
      { path: 'payment_pass_pool/' + code, fields: { code, status: 'claimed', purpose: 'restaurante', mac_address: mac, mikrotik_synced: false, claimed_at: at, ttl_ms: MEAL_SECONDS * 1000, expires_at: next.deadline_at } },
    ]);
    if (saved) return deliver(next, mac, deps);
  }
  return { status: 503, reason: 'BUSY', error: 'Hay varias personas pidiendo acceso. Intenta de nuevo en unos segundos.' };
}

async function deliver(mine, mac, deps) {
  const code = mine.temp_code, opId = 'CHECKOUT_' + code, pass = await deps.getDoc('/payment_pass_pool/' + code);
  const left = Math.max(0, MAX_ATTEMPTS - Number(mine.attempts || 0));
  if (pass?.mikrotik_synced) return { status: 200, ok: true, code, seconds: MEAL_SECONDS, attemptsLeft: left, expiresAt: mine.deadline_at };
  if (!deps.queued(opId)) {
    await deps.enqueue({ op_id: opId, action: 'prepare_checkout_user', code, mac, expires_at: mine.deadline_at, limit_sec: MEAL_SECONDS });
  }
  return { status: 202, pending: true, attemptsLeft: left };
}

module.exports = { requestMealAccess, validCode, currentMealCode, changeMealCode, mealEnabled, MEAL_SECONDS, MAX_ATTEMPTS, DAILY_MAX };
