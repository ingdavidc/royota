'use strict';

const crypto = require('crypto');
const config = require('../config');
const { CHECKOUT_CODE, CHECKOUT_TTL_MS } = require('./mikrotik-payment-access');
const {
  hasServiceAccount,
  firestoreFetch,
  commitWrites,
  getDocumentResourceName,
  toFirestoreFields,
  decodeFirestoreValue,
  isFirestoreQuotaBackoffActive,
  isFirestoreBackgroundPaused,
} = require('./firestore-client');
const {
  parseDurationMs,
  getBogotaDateStr,
  getBogotaMidnightMs,
} = require('../utils/helpers');

const CODE_CHARSET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

const REGEX_CODE = /^[A-Z0-9_-]{3,24}$/;
const REGEX_MAC = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;
const REGEX_PROFILE = /^[A-Za-z0-9 _.-]{1,32}$/;
const REGEX_DURATION = /^([1-9]\d{0,3})([mhdw])$/;
const REGEX_SPEED = /^(\d+[kKmMgG]?)\/(\d+[kKmMgG]?)$/;

const BOT_POOL_TARGET_PER_PLAN = 5;
const MAX_PENDING_OPS_PER_BATCH = 12;
const QUEUE_STALE_POLL_MS = 30 * 60 * 1000;
const SYNC_BATCH_CLEANUP_POLL_MS = 6 * 60 * 60 * 1000;
const SYNC_BATCH_RETENTION_MS = 24 * 60 * 60 * 1000;
let _lastSyncBatchCleanupMs = 0;
const POOL_RESTOCK_POLL_MS = 6 * 60 * 60 * 1000;
const LIVE_CACHE_TTL_MS = 5 * 60 * 1000;
const PAYMENT_ACCESS_ATTEMPTS = 2;
const TRIAL_DEFAULT_DURATION_MINUTES = CHECKOUT_TTL_MS / 60_000;
const PAY_PASS_END_OP = /^END_PAY_(P(?:[A-Z0-9]{5}|[A-Z0-9]{10}))$/;

function getTrialPolicy(settings) {
  const maxAttempts = Math.min(10, Math.max(1, parseInt(settings?.trial_max_attempts, 10) || PAYMENT_ACCESS_ATTEMPTS));
  const durationMinutes = Math.min(30, Math.max(1, parseInt(settings?.trial_duration_minutes, 10) || TRIAL_DEFAULT_DURATION_MINUTES));
  return {
    maxAttempts,
    durationMinutes,
    ttlMs: durationMinutes * 60 * 1000,
  };
}

const _cache = {
  settings: { value: null, ts: 0 },
  plans: { value: null, ts: 0 },
  kiosks: { value: null, ts: 0 },
};

const _queueState = {
  initialized: false,
  lastFirestorePullMs: 0,
  lastPoolCheckMs: 0,
  ops: new Map(), // opId -> op object
};

// -------------------- Sanitization & Date Helpers --------------------

function normalizeCode(raw) {
  const code = String(raw || '').trim().toUpperCase();
  return REGEX_CODE.test(code) ? code : null;
}

function normalizeMac(raw) {
  const mac = String(raw || '').trim().toUpperCase().replace(/-/g, ':');
  return REGEX_MAC.test(mac) ? mac : null;
}

function normalizePhone(raw) {
  return String(raw || '').replace(/\D/g, '');
}

function generateRandomCode(prefix = '', randomLen = 6) {
  const bytes = crypto.randomBytes(randomLen);
  let out = prefix;
  for (let i = 0; i < randomLen; i++) {
    out += CODE_CHARSET[bytes[i] % CODE_CHARSET.length];
  }
  return out;
}

/**
 * Resolves a MikroTik profile name safely without letting multi-speed plans
 * accidentally overwrite the shared "default" profile rate-limit.
 */
function resolveEffectiveProfileName(plan) {
  const rawProfile = String(plan?.profile_name || '').trim();
  const planName = String(plan?.name || '').trim();
  const speed = String(plan?.speed_limit || '').trim();

  if (rawProfile && rawProfile !== 'default' && REGEX_PROFILE.test(rawProfile)) {
    return rawProfile;
  }

  if (planName && REGEX_PROFILE.test(planName)) {
    return planName;
  }

  if (speed && REGEX_SPEED.test(speed)) {
    const slug = 'royota-' + speed.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (REGEX_PROFILE.test(slug)) return slug;
  }

  return REGEX_PROFILE.test(rawProfile) ? rawProfile : 'default';
}

function computeVoucherExpiryIso(activatedAtInput, durationStr) {
  const activatedDate = activatedAtInput instanceof Date
    ? activatedAtInput
    : new Date(activatedAtInput || Date.now());
  const activatedMs = activatedDate.getTime();
  const durMs = parseDurationMs(durationStr || '1h') || 3600000;
  const endMs = Math.min(activatedMs + durMs, getBogotaMidnightMs(activatedDate));
  return new Date(endMs).toISOString();
}

function isVoucherExpiredSSOT(voucher, nowInput = Date.now()) {
  if (!voucher) return true;
  if (voucher.status === 'expired' || voucher.status === 'revoked') return true;
  if (voucher.status !== 'active') return false;

  const nowDate = nowInput instanceof Date ? nowInput : new Date(nowInput);
  const nowMs = nowDate.getTime();

  if (voucher.expires_at) {
    const expMs = new Date(voucher.expires_at).getTime();
    if (!Number.isNaN(expMs) && expMs <= nowMs) return true;
  }

  if (voucher.activated_at) {
    const actDate = new Date(voucher.activated_at);
    if (!Number.isNaN(actDate.getTime())) {
      if (getBogotaDateStr(actDate) < getBogotaDateStr(nowDate)) {
        return true;
      }
    }
  }

  return false;
}

// -------------------- Low-Level Firestore REST Helpers --------------------

function normalizeRelPath(relPath) {
  const p = String(relPath || '');
  return p.startsWith('/') ? p : `/${p}`;
}

function decodeDoc(doc) {
  if (!doc || !doc.name) return null;
  const out = {
    _id: doc.name.split('/').pop(),
    _updateTime: doc.updateTime || null,
  };
  if (doc.fields) {
    for (const [k, v] of Object.entries(doc.fields)) {
      out[k] = decodeFirestoreValue(v);
    }
  }
  return out;
}

function sanitizeFlatFields(obj) {
  const clean = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (k.startsWith('_') || v === undefined) continue;
    if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      clean[k] = v;
    } else {
      clean[k] = JSON.stringify(v);
    }
  }
  return clean;
}

function makeFirestoreHttpError(opLabel, res, body) {
  const err = new Error(`${opLabel} failed (${res.status}): ${String(body || '').slice(0, 180)}`);
  err.status = res.status;
  err.isQuotaExceeded = res.status === 429;
  return err;
}

async function getDoc(relPath) {
  const res = await firestoreFetch(normalizeRelPath(relPath), { method: 'GET' });
  if (res.status === 404) return null;
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw makeFirestoreHttpError(`Firestore GET ${relPath}`, res, body);
  }
  return decodeDoc(await res.json());
}

async function setDoc(relPath, dataObj, options = {}) {
  const flat = sanitizeFlatFields(dataObj);
  if (options.updateTime) {
    // El nombre del recurso va en el cuerpo JSON (no en la URL): los ids con caracteres codificados (p. ej. MAC) deben ir sin codificar.
    const cleanRel = normalizeRelPath(relPath).replace(/^\/+/, '')
      .split('/').map((seg) => { try { return decodeURIComponent(seg); } catch { return seg; } }).join('/');
    const write = {
      update: {
        name: getDocumentResourceName(cleanRel),
        fields: toFirestoreFields(flat),
      },
      currentDocument: { updateTime: options.updateTime },
    };
    if (options.merge !== false) {
      write.updateMask = { fieldPaths: Object.keys(flat) };
    }
    const commitRes = await commitWrites([write]);
    if (!commitRes.ok) {
      const bodyStr = JSON.stringify(commitRes.data || {});
      if (
        commitRes.status === 409
        || commitRes.status === 412
        || (commitRes.status === 400 && /FAILED_PRECONDITION|ALREADY_EXISTS|does not match/i.test(bodyStr))
      ) {
        const err = new Error('FIRESTORE_PRECONDITION_FAILED');
        err.code = 'PRECONDITION_FAILED';
        err.status = commitRes.status;
        throw err;
      }
      throw makeFirestoreHttpError(`Firestore COMMIT ${relPath}`, { status: commitRes.status }, bodyStr);
    }
    const newUpdateTime = commitRes.data?.writeResults?.[0]?.updateTime || null;
    const docId = decodeURIComponent(cleanRel.split('/').pop() || '');
    return {
      _id: docId,
      _updateTime: newUpdateTime,
      ...flat,
    };
  }

  const params = [];
  if (options.merge !== false) {
    for (const key of Object.keys(flat)) {
      params.push(`updateMask.fieldPaths=${encodeURIComponent(key)}`);
    }
  }
  if (options.exists === true) {
    params.push('currentDocument.exists=true');
  } else if (options.exists === false) {
    params.push('currentDocument.exists=false');
  }

  const qs = params.length > 0 ? `?${params.join('&')}` : '';
  const res = await firestoreFetch(`${normalizeRelPath(relPath)}${qs}`, {
    method: 'PATCH',
    body: JSON.stringify({ fields: toFirestoreFields(flat) }),
  });

  if (res.status === 409 || res.status === 412) {
    const err = new Error('FIRESTORE_PRECONDITION_FAILED');
    err.code = 'PRECONDITION_FAILED';
    err.status = res.status;
    throw err;
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    if (res.status === 400 && /FAILED_PRECONDITION|ALREADY_EXISTS|does not match/i.test(body)) {
      const err = new Error('FIRESTORE_PRECONDITION_FAILED');
      err.code = 'PRECONDITION_FAILED';
      err.status = res.status;
      throw err;
    }
    throw makeFirestoreHttpError(`Firestore PATCH ${relPath}`, res, body);
  }

  return decodeDoc(await res.json());
}

async function createDoc(collectionPath, dataObj, docId = null) {
  const flat = sanitizeFlatFields(dataObj);
  if (docId) {
    return setDoc(`/${collectionPath}/${encodeURIComponent(docId)}`, flat, {
      merge: false,
      exists: false,
    });
  }
  const res = await firestoreFetch(`/${collectionPath}`, {
    method: 'POST',
    body: JSON.stringify({ fields: toFirestoreFields(flat) }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw makeFirestoreHttpError(`Firestore POST ${collectionPath}`, res, body);
  }
  return decodeDoc(await res.json());
}

async function deleteDoc(relPath) {
  const res = await firestoreFetch(normalizeRelPath(relPath), { method: 'DELETE' });
  if (res.status === 404) return false;
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw makeFirestoreHttpError(`Firestore DELETE ${relPath}`, res, body);
  }
  return true;
}

async function runQuery(structuredQuery) {
  const res = await firestoreFetch(':runQuery', {
    method: 'POST',
    body: JSON.stringify({ structuredQuery }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw makeFirestoreHttpError('Firestore runQuery', res, body);
  }
  const rows = await res.json();
  if (!Array.isArray(rows)) return [];
  const docs = [];
  for (const row of rows) {
    if (row && row.document) docs.push(decodeDoc(row.document));
  }
  return docs;
}

async function listCollection(collectionPath, pageSize = 300) {
  const docs = [];
  let pageToken = '';
  do {
    const qs = `?pageSize=${pageSize}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
    const res = await firestoreFetch(`/${collectionPath}${qs}`, { method: 'GET' });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw makeFirestoreHttpError(`Firestore LIST ${collectionPath}`, res, body);
    }
    const json = await res.json();
    if (Array.isArray(json.documents)) {
      for (const d of json.documents) docs.push(decodeDoc(d));
    }
    pageToken = json.nextPageToken || '';
  } while (pageToken);
  return docs;
}

// -------------------- Settings, Plans & Kiosks SSOT --------------------

function invalidateSettingsCache() {
  _cache.settings = { value: null, ts: 0 };
}

function invalidatePlansCache() {
  _cache.plans = { value: null, ts: 0 };
}

function invalidateKiosksCache() {
  _cache.kiosks = { value: null, ts: 0 };
}

function normalizeSettingsMap(raw) {
  const s = raw || {};
  return {
    business_name: String(s.business_name || 'Río Royota - WiFi'),
    business_slogan: String(s.business_slogan || 'Un paraíso natural junto al río · Conexión WiFi'),
    whatsapp_number: String(s.whatsapp_number || config.whatsapp.paymentPhone || '573203778210'),
    whatsapp_message: String(s.whatsapp_message || 'Hola! Deseo comprar una ficha de internet WiFi.'),
    payment_phone: String(s.payment_phone || config.whatsapp.paymentPhone || '3174251419'),
    payment_holder_name: String(s.payment_holder_name || ''),
    online_purchase_active: String(s.online_purchase_active !== undefined ? s.online_purchase_active : '1'),
    wompi_mode: s.wompi_mode === 'sandbox' ? 'sandbox' : (s.wompi_mode === 'production' ? 'production' : (config.wompi?.mode || 'production')),
    info_active: String(s.info_active !== undefined ? s.info_active : '1'),
    info_badge: String(s.info_badge || 'Avisos & Servicios del Balneario'),
    info_title: String(s.info_title || '¡Bienvenidos al Río Royota!'),
    info_content: String(s.info_content || ''),
  };
}

function readSettingsFromSqlite(db) {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const obj = {};
  for (const r of rows) obj[r.key] = r.value;
  return normalizeSettingsMap(obj);
}

async function getSettingsLive({ force = false, db = null } = {}) {
  const now = Date.now();
  if (!force && _cache.settings.value && (now - _cache.settings.ts) < LIVE_CACHE_TTL_MS) {
    return _cache.settings.value;
  }

  if (hasServiceAccount() && !isFirestoreQuotaBackoffActive()) {
    try {
      const doc = await getDoc('/settings/general');
      if (doc) {
        const normalized = normalizeSettingsMap(doc);
        _cache.settings = { value: normalized, ts: now };
        return normalized;
      }
    } catch (err) {
      console.error('[FirestoreStore] getSettingsLive fallback:', err.message);
      if (_cache.settings.value) return _cache.settings.value;
    }
  } else if (_cache.settings.value) {
    return _cache.settings.value;
  }

  const fallback = db ? readSettingsFromSqlite(db) : normalizeSettingsMap({});
  _cache.settings = { value: fallback, ts: now };
  return fallback;
}

async function updateSettingsLive(patchObj, db = null) {
  const clean = sanitizeFlatFields(patchObj);
  if (db) {
    try {
      const upsert = db.prepare(`
        INSERT INTO settings (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `);
      for (const [k, v] of Object.entries(clean)) {
        upsert.run(k, String(v ?? ''));
      }
    } catch (err) {
      console.error('[FirestoreStore] SQLite settings mirror warn:', err.message);
    }
  }
  if (hasServiceAccount()) {
    await setDoc('/settings/general', clean, { merge: true });
  }
  invalidateSettingsCache();
  return getSettingsLive({ force: true, db });
}

async function getPlansLive({ force = false, includeInactive = false, db = null } = {}) {
  const now = Date.now();
  if (!includeInactive && !force && _cache.plans.value && (now - _cache.plans.ts) < LIVE_CACHE_TTL_MS) {
    return _cache.plans.value;
  }

  let plans = null;
  if (hasServiceAccount() && !isFirestoreQuotaBackoffActive()) {
    try {
      const docs = includeInactive
        ? await listCollection('plans', 100)
        : await runQuery({
            from: [{ collectionId: 'plans' }],
            where: {
              fieldFilter: {
                field: { fieldPath: 'is_active' },
                op: 'EQUAL',
                value: { integerValue: '1' },
              },
            },
          });
      plans = docs
        .map((d) => ({
          id: d._id,
          firestore_id: d._id,
          name: String(d.name || ''),
          duration: String(d.duration || '1h'),
          speed_limit: String(d.speed_limit || '2M/3M'),
          price: Number(d.price || 0),
          data_limit: d.data_limit || null,
          shared_users: Number(d.shared_users || 1),
          profile_name: String(d.profile_name || 'default'),
          description: String(d.description || ''),
          is_active: Number(d.is_active ?? 1),
          created_at: d.created_at || null,
        }))
        .sort((a, b) => a.price - b.price || a.name.localeCompare(b.name));

      if (!includeInactive) {
        _cache.plans = { value: plans, ts: now };
      }
      return plans;
    } catch (err) {
      console.error('[FirestoreStore] getPlansLive fallback:', err.message);
      if (!includeInactive && _cache.plans.value) return _cache.plans.value;
    }
  } else if (!includeInactive && _cache.plans.value) {
    return _cache.plans.value;
  }

  if (db) {
    const sql = includeInactive
      ? 'SELECT * FROM plans ORDER BY price ASC'
      : 'SELECT * FROM plans WHERE is_active = 1 ORDER BY price ASC';
    plans = db.prepare(sql).all();
    if (!includeInactive) _cache.plans = { value: plans, ts: now };
    return plans;
  }

  return [];
}

function findPlanForVoucher(plans, voucher) {
  if (!Array.isArray(plans) || !voucher) return null;
  const pid = String(voucher.plan_id || '');
  const pName = String(voucher.plan_name || '').trim().toLowerCase();
  return (
    plans.find((p) => String(p.id) === pid || String(p.firestore_id) === pid) ||
    plans.find((p) => String(p.name || '').trim().toLowerCase() === pName) ||
    null
  );
}

async function readConfiguredKiosks() {
  const docs = await listCollection('kiosks', 50);
  return docs
    .filter((kiosk) => kiosk.is_active == null || kiosk.is_active === 1 || kiosk.is_active === true)
    .map((kiosk) => ({
      id: kiosk._id,
      name: kiosk.name || 'Caseta autorizada',
      location: kiosk.location || '',
      contact: kiosk.contact || '',
      notes: kiosk.notes || '',
      sort_order: Number(kiosk.sort_order || 0),
      is_active: 1,
    }))
    .sort((a, b) => (a.sort_order - b.sort_order) || a.name.localeCompare(b.name));
}

async function getKiosksLive({ force = false, db = null } = {}) {
  const now = Date.now();
  if (!force && _cache.kiosks.value && (now - _cache.kiosks.ts) < LIVE_CACHE_TTL_MS) {
    return _cache.kiosks.value;
  }

  if (hasServiceAccount() && !isFirestoreQuotaBackoffActive()) {
    try {
      const list = await readConfiguredKiosks();
      _cache.kiosks = { value: list, ts: now };
      return list;
    } catch (err) {
      console.error('[FirestoreStore] getKiosksLive fallback:', err.message);
      if (_cache.kiosks.value) return _cache.kiosks.value;
    }
  } else if (_cache.kiosks.value) {
    return _cache.kiosks.value;
  }

  if (db) {
    const rows = db.prepare('SELECT * FROM kiosks WHERE is_active = 1 ORDER BY sort_order ASC, id ASC').all();
    _cache.kiosks = { value: rows, ts: now };
    return rows;
  }
  return [];
}

// -------------------- Queue & Pool Management --------------------

function toQueueOp(raw) {
  if (!raw || !raw.op_id) return null;
  return {
    op_id: String(raw.op_id),
    action: String(raw.action || ''),
    code: raw.code ? String(raw.code) : '',
    ...(raw.paid_code ? { paid_code: String(raw.paid_code) } : {}),
    ...(raw.expires_at ? { expires_at: String(raw.expires_at) } : {}),
    ...(raw.limit_sec ? { limit_sec: Number(raw.limit_sec) } : {}),
    profile_name: raw.profile_name ? String(raw.profile_name) : 'default',
    speed_limit: raw.speed_limit ? String(raw.speed_limit) : '',
    duration: raw.duration ? String(raw.duration) : '',
    shared_users: Number(raw.shared_users || 1),
    comment: raw.comment ? String(raw.comment) : '',
    pool_type: raw.pool_type ? String(raw.pool_type) : '',
    mac: raw.mac ? String(raw.mac) : '',
    address: raw.address ? String(raw.address) : '',
    bind_type: raw.bind_type ? String(raw.bind_type) : 'bypassed',
    plan_id: raw.plan_id ? String(raw.plan_id) : '',
    plan_name: raw.plan_name ? String(raw.plan_name) : '',
    status: String(raw.status || 'pending'),
    created_at: raw.created_at || new Date().toISOString(),
  };
}

const hasQueuedOp = (opId) => _queueState.ops.has(opId);

async function enqueueMikrotikOp(opInput) {
  const op = toQueueOp(opInput);
  if (!op) return null;

  _queueState.ops.set(op.op_id, op);

  if (hasServiceAccount() && !isFirestoreQuotaBackoffActive()) {
    try {
      await setDoc(`/mikrotik_queue/${encodeURIComponent(op.op_id)}`, {
        ...op,
        status: 'pending',
      }, { merge: false });
    } catch (err) {
      console.warn('[FirestoreStore] enqueueMikrotikOp Firestore warn (cola en memoria activa):', err.message);
    }
  }
  return op;
}

async function cleanupOldSyncBatches({ force = false } = {}) {
  if (!hasServiceAccount() || isFirestoreBackgroundPaused()) return 0;
  const now = Date.now();
  if (!force && (now - _lastSyncBatchCleanupMs) < SYNC_BATCH_CLEANUP_POLL_MS) return 0;
  _lastSyncBatchCleanupMs = now;
  try {
    // Un solo filtro por vencimiento: borra lotes (confirmados o no) vencidos hace más de 24 h.
    // Un lote vencido sin ACK ya no se entrega: las órdenes siguen en la cola y reciben un lote nuevo.
    const cutoffIso = new Date(now - SYNC_BATCH_RETENTION_MS).toISOString();
    const docs = await runQuery({
      from: [{ collectionId: 'sync_batches' }],
      where: {
        fieldFilter: {
          field: { fieldPath: 'expires_at' },
          op: 'LESS_THAN',
          value: { stringValue: cutoffIso },
        },
      },
      limit: 25,
    });
    const toDelete = docs.filter((b) => b._id || b.batch_id);
    if (!toDelete.length) return 0;
    const results = await Promise.allSettled(
      toDelete.map((b) => deleteDoc(`/sync_batches/${encodeURIComponent(b._id || b.batch_id)}`))
    );
    return results.filter((r) => r.status === 'fulfilled').length;
  } catch (_) {
    return 0;
  }
}

async function pullPendingQueueFromFirestore() {
  if (!hasServiceAccount() || isFirestoreQuotaBackoffActive()) return;
  const docs = await runQuery({
    from: [{ collectionId: 'mikrotik_queue' }],
    where: {
      fieldFilter: {
        field: { fieldPath: 'status' },
        op: 'EQUAL',
        value: { stringValue: 'pending' },
      },
    },
    limit: 60,
  });
  for (const d of docs) {
    const op = toQueueOp(d);
    if (op) _queueState.ops.set(op.op_id, op);
  }
  _queueState.lastFirestorePullMs = Date.now();
  cleanupOldSyncBatches().catch(() => {});
}

async function getPendingMikrotikOps({ forceFirestore = false, db = null, exclude = null } = {}) {
  const now = Date.now();
  const stale = !_queueState.initialized || (now - _queueState.lastFirestorePullMs) >= QUEUE_STALE_POLL_MS;
  const pullAllowed = !isFirestoreQuotaBackoffActive() && (!_queueState.initialized || forceFirestore || !isFirestoreBackgroundPaused());
  if (hasServiceAccount() && pullAllowed && (forceFirestore || stale)) {
    _queueState.initialized = true;
    _queueState.lastFirestorePullMs = now;
    try {
      await pullPendingQueueFromFirestore();
    } catch (err) {
      console.error('[FirestoreStore] pullPendingQueue err:', err.message);
    }
  }

  // Verificar inventario pre-provisionado únicamente al arranque y cada 6h (los consumos ya reponen 1x1)
  const poolDue = _queueState.lastPoolCheckMs === 0 || (now - _queueState.lastPoolCheckMs) >= POOL_RESTOCK_POLL_MS;
  if (hasServiceAccount() && !isFirestoreBackgroundPaused() && poolDue) {
    _queueState.lastPoolCheckMs = now;
    ensurePoolsStocked({ db }).catch((err) => {
      console.error('[FirestoreStore] background pool stock err:', err.message);
    });
  }

  return Array.from(_queueState.ops.values())
    .filter((o) => o.status === 'pending')
    .filter((o) => !exclude || !exclude(o))
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
    .slice(0, MAX_PENDING_OPS_PER_BATCH);
}

async function ackMikrotikOps({ opIds = [], voucherCodes = [], payPassCodes = [], activePayCodes = [], db = null } = {}) {
  const nowIso = new Date().toISOString();

  if (hasServiceAccount()) {
    const endedPassOps = opIds.filter((id) => PAY_PASS_END_OP.test(id));
    const results = await Promise.allSettled(endedPassOps.map((id) => {
      const [, code] = PAY_PASS_END_OP.exec(id);
      return setDoc(`/payment_pass_pool/${code}`, { ended_at: nowIso }, { exists: true });
    }));
    const unrecorded = new Set(endedPassOps.filter((_, index) => results[index].status === 'rejected'));
    opIds = opIds.filter((id) => !unrecorded.has(id));
    for (const id of endedPassOps) {
      const [, code] = PAY_PASS_END_OP.exec(id);
      if (!unrecorded.has(id) && CHECKOUT_CODE.test(code)) opIds.push('CHECKOUT_' + code);
    }
  }

  for (const id of opIds) {
    _queueState.ops.delete(id);
  }

  if (db && voucherCodes.length > 0) {
    try {
      const upd = db.prepare('UPDATE vouchers SET mikrotik_synced = 1 WHERE code = ?');
      for (const code of voucherCodes) upd.run(code);
    } catch (_) { /* ignore */ }
  }

  if (!hasServiceAccount()) return;

  const results = await Promise.allSettled([
    ...opIds.map((opId) => deleteDoc(`/mikrotik_queue/${encodeURIComponent(opId)}`)),
    // exists:true: una confirmación tardía nunca recrea una ficha eliminada
    ...voucherCodes.map((code) =>
      setDoc(`/vouchers/${encodeURIComponent(code)}`, { mikrotik_synced: true, synced_at: nowIso }, { exists: true })
        .catch((err) => { if (err.status !== 404 && err.code !== 'PRECONDITION_FAILED') throw err; })
    ),
    ...payPassCodes.map((code) =>
      setDoc(`/payment_pass_pool/${encodeURIComponent(code)}`, { mikrotik_synced: true, synced_at: nowIso })
    ),
    ...activePayCodes.map(async (entry) => {
      const code = typeof entry === 'string' ? entry : entry?.code;
      const uptimeSec = typeof entry === 'object' && entry !== null ? Math.max(0, Number(entry.uptimeSec || 0)) : 0;
      if (!code) return;
      const p = await getDoc(`/payment_pass_pool/${encodeURIComponent(code)}`);
      if (p && !p.active_confirmed_at) {
        const firstConnMs = Date.now() - (uptimeSec * 1000);
        const firstConnIso = new Date(firstConnMs).toISOString();
        const ttlMs = Number(p.ttl_ms || TRIAL_DEFAULT_DURATION_MINUTES * 60 * 1000);
        const capMs = p.expires_at ? Date.parse(p.expires_at) : Infinity;
        const effectiveExpMs = Math.min(firstConnMs + ttlMs, Number.isFinite(capMs) ? capMs : Infinity);
        const effectiveExpIso = new Date(effectiveExpMs).toISOString();
        await setDoc(`/payment_pass_pool/${encodeURIComponent(code)}`, {
          active_confirmed_at: firstConnIso,
          effective_expires_at: effectiveExpIso,
        }, { merge: true });
        if (p.mac_address) {
          const trialPath = `/wa_trials/${encodeURIComponent(p.mac_address)}`;
          const trial = await getDoc(trialPath).catch(() => null);
          if (trial && trial.temp_code === code && !trial.login_confirmed_at) {
            await setDoc(trialPath, {
              login_confirmed_at: firstConnIso,
              temp_expires_at: effectiveExpIso,
            }, { merge: true });
          }
        }
      }
    }),
  ]);
  const failed = results.filter((r) => r.status === 'rejected');
  if (failed.length > 0) {
    throw new Error(`Fallo persistiendo ${failed.length} confirmación(es) ACK en Firestore`);
  }
}

async function enqueuePlanPoolRefill(plan, countNeeded) {
  if (!plan || countNeeded <= 0) return 0;
  const profileName = resolveEffectiveProfileName(plan);
  let created = 0;
  const nowIso = new Date().toISOString();

  for (let i = 0; i < countNeeded; i++) {
    let code = generateRandomCode('WSP-', 5);
    // Guarantee non-collision via createDoc exists=false
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await createDoc('vouchers', {
          code,
          plan_id: String(plan.id),
          plan_name: String(plan.name),
          duration: String(plan.duration),
          speed_limit: String(plan.speed_limit || '2M/3M'),
          price: Number(plan.price || 0),
          shared_users: Number(plan.shared_users || 1),
          profile_name: profileName,
          batch_id: 'BOT-POOL',
          pool_type: 'bot_pool',
          status: 'available',
          mikrotik_synced: false,
          created_at: nowIso,
        }, code);
        break;
      } catch (err) {
        if (err.code === 'PRECONDITION_FAILED') {
          code = generateRandomCode('WSP-', 5);
          continue;
        }
        throw err;
      }
    }

    await enqueueMikrotikOp({
      op_id: `CREATE_WSP_${code}`,
      action: 'create_user',
      code,
      profile_name: profileName,
      speed_limit: String(plan.speed_limit || '2M/3M'),
      duration: String(plan.duration),
      shared_users: Number(plan.shared_users || 1),
      comment: `WSP-POOL ${plan.name}`,
      pool_type: 'bot_pool',
      plan_id: String(plan.id),
      plan_name: String(plan.name),
      created_at: nowIso,
    });
    created++;
  }
  return created;
}

/**
 * Fichas disponibles de la reserva en línea. Se filtran por estado: las vendidas se acumulan y, si ocupan el límite de lectura,
 * el servidor deja de ver las que están listas y crea otras seis en el router por cada venta.
 */
const availablePoolVouchers = () => runQuery({
  from: [{ collectionId: 'vouchers' }],
  where: {
    compositeFilter: {
      op: 'AND',
      filters: [['pool_type', 'bot_pool'], ['status', 'available']].map(([fieldPath, stringValue]) => ({
        fieldFilter: { field: { fieldPath }, op: 'EQUAL', value: { stringValue } },
      })),
    },
  },
  limit: 120,
});

async function ensurePoolsStocked({ force = false, db = null } = {}) {
  if (!hasServiceAccount()) return { botCreated: 0 };

  const now = Date.now();
  if (!force && _queueState.lastPoolCheckMs > 0 && (now - _queueState.lastPoolCheckMs) < 15000 && _queueState.initialized) {
    // caller can explicitly set force=true when claiming/booting
  }

  let botCreated = 0;
  try {
    const [plans, poolVouchers] = await Promise.all([
      getPlansLive({ db }),
      availablePoolVouchers(),
    ]);

    for (const plan of plans) {
      const availableForPlan = poolVouchers.filter(
        (v) => v.status === 'available' && String(v.plan_id) === String(plan.id)
      );
      const missing = BOT_POOL_TARGET_PER_PLAN - availableForPlan.length;
      if (missing > 0) {
        botCreated += await enqueuePlanPoolRefill(plan, missing);
      }
    }

    _queueState.lastPoolCheckMs = Date.now();
  } catch (err) {
    console.error('[FirestoreStore] ensurePoolsStocked err:', err.message);
  }

  return { botCreated };
}

/**
 * Claims a pre-provisioned WSP- voucher from Firestore bot_pool (0s router latency when synced).
 * Falls back to queueing a fresh WSP- voucher immediately if pool temporarily empty.
 */
async function findClaimedVoucherForPayment({ reference = null, transactionId = null } = {}) {
  if (!hasServiceAccount()) return null;
  if (transactionId) {
    const byTx = await runQuery({
      from: [{ collectionId: 'vouchers' }],
      where: {
        fieldFilter: {
          field: { fieldPath: 'payment_id' },
          op: 'EQUAL',
          value: { stringValue: String(transactionId) },
        },
      },
      limit: 1,
    });
    if (byTx.length) return { code: byTx[0].code, instantReady: Boolean(byTx[0].mikrotik_synced), voucher: byTx[0] };
  }
  if (reference) {
    const byRef = await runQuery({
      from: [{ collectionId: 'vouchers' }],
      where: {
        fieldFilter: {
          field: { fieldPath: 'payment_ref' },
          op: 'EQUAL',
          value: { stringValue: String(reference) },
        },
      },
      limit: 1,
    });
    if (byRef.length) return { code: byRef[0].code, instantReady: Boolean(byRef[0].mikrotik_synced), voucher: byRef[0] };
  }
  return null;
}

async function ensurePostClaimSideEffects({
  voucher,
  plan,
  senderPhone,
  paymentId,
  paymentMethod = 'whatsapp_bot',
} = {}) {
  if (!hasServiceAccount() || !voucher?.code) return;
  const nowIso = new Date().toISOString();
  const todayBogota = getBogotaDateStr();
  const profileName = resolveEffectiveProfileName(plan);

  await createDoc('sales', {
    voucher_id: voucher.code,
    voucher_code: voucher.code,
    plan_id: String(plan.id),
    plan_name: String(plan.name),
    amount: Number(plan.price || 0),
    payment_method: paymentMethod,
    customer_phone: String(senderPhone || ''),
    date: todayBogota,
    notes: `Venta automática (${senderPhone || ''})`,
    created_at: nowIso,
  }, paymentId ? `SALE_${String(paymentId).replace(/[^A-Za-z0-9_-]/g, '_')}` : null).catch((e) => {
    if (e.code !== 'PRECONDITION_FAILED') throw e;
  });

  if (!voucher.mikrotik_synced) {
    await enqueueMikrotikOp({
      op_id: `CREATE_WSP_${voucher.code}`,
      action: 'create_user',
      code: voucher.code,
      profile_name: profileName,
      speed_limit: String(plan.speed_limit || '2M/3M'),
      duration: String(plan.duration || '1h'),
      shared_users: 1,
      comment: `WSP-SOLD ${senderPhone || ''}`,
      pool_type: 'bot_pool',
      plan_id: String(plan.id),
      plan_name: String(plan.name),
      created_at: nowIso,
    }).catch((e) => {
      if (e.code !== 'PRECONDITION_FAILED') throw e;
    });
  }
}

async function claimBotPoolVoucherSSOT({
  plan,
  senderPhone,
  paymentId = null,
  paymentRef = null,
  paymentMethod = 'whatsapp_bot',
  db = null,
  deliveryFence = null,
} = {}) {
  const nowIso = new Date().toISOString();
  const todayBogota = getBogotaDateStr();
  const profileName = resolveEffectiveProfileName(plan);
  const safeTxId = paymentId ? String(paymentId).replace(/[^A-Za-z0-9_-]/g, '_') : null;
  const deterministicSaleId = safeTxId
    ? `SALE_${safeTxId}`
    : `SALE_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

  async function executeAtomicClaimCommit({
    code,
    voucherFields,
    voucherPrecondition,
    saleFields,
    queueOp = null,
  }) {
    const writes = [];
    const hasFence = Boolean(deliveryFence && deliveryFence.deliveryPath && deliveryFence.updateTime);
    if (hasFence) {
      writes.push({
        update: {
          name: getDocumentResourceName(deliveryFence.deliveryPath),
          fields: toFirestoreFields({
            claim_stage: 'CLAIMED',
            claim_fence: String(deliveryFence.expectedWorkerId || ''),
            claimed_voucher_code: code,
          }),
        },
        updateMask: { fieldPaths: ['claim_stage', 'claim_fence', 'claimed_voucher_code'] },
        currentDocument: { updateTime: deliveryFence.updateTime },
      });
    }

    const voucherWrite = {
      update: {
        name: getDocumentResourceName(`vouchers/${encodeURIComponent(code)}`),
        fields: toFirestoreFields(voucherFields),
      },
      currentDocument: voucherPrecondition,
    };
    if (voucherPrecondition.updateTime) {
      voucherWrite.updateMask = { fieldPaths: Object.keys(voucherFields) };
    }
    writes.push(voucherWrite);

    writes.push({
      update: {
        name: getDocumentResourceName(`sales/${encodeURIComponent(deterministicSaleId)}`),
        fields: toFirestoreFields(saleFields),
      },
    });

    if (queueOp) {
      writes.push({
        update: {
          name: getDocumentResourceName(`mikrotik_queue/${encodeURIComponent(queueOp.op_id)}`),
          fields: toFirestoreFields(queueOp),
        },
      });
    }

    const res = await commitWrites(writes);
    if (!res.ok) {
      if (res.status === 409 || res.status === 400 || res.status === 412) {
        if (hasFence) {
          const curDelivery = await getDoc(deliveryFence.deliveryPath).catch(() => null);
          const fenceStillValid = Boolean(
            curDelivery
            && curDelivery.lease_owner === deliveryFence.expectedWorkerId
            && curDelivery.status !== 'APPROVED'
            && curDelivery._updateTime === deliveryFence.updateTime
          );
          if (!fenceStillValid) {
            const fenceErr = new Error('DELIVERY_FENCE_LOST');
            fenceErr.code = 'PRECONDITION_FAILED';
            throw fenceErr;
          }
        }
        const conflictErr = new Error('Firestore commit precondition failed');
        conflictErr.code = 'PRECONDITION_FAILED';
        conflictErr.isCandidateConflict = true;
        throw conflictErr;
      }
      throw new Error(`Firestore commit error (${res.status}): ${JSON.stringify(res.data)}`);
    }

    const writeResults = Array.isArray(res.data?.writeResults) ? res.data.writeResults : [];
    const deliveryUpdateTime = hasFence ? (writeResults[0]?.updateTime || null) : null;
    return { deliveryUpdateTime };
  }

  if (hasServiceAccount()) {
    try {
      const poolVouchers = await availablePoolVouchers();

      const candidates = poolVouchers
        .filter((v) => v.status === 'available' && String(v.plan_id) === String(plan.id))
        .sort((a, b) => Number(Boolean(b.mikrotik_synced)) - Number(Boolean(a.mikrotik_synced)));

      for (const candidate of candidates) {
        const voucherPatch = {
          status: 'sold',
          is_sold: true,
          sold_at: nowIso,
          payment_method: paymentMethod,
          customer_phone: String(senderPhone || ''),
          payment_id: paymentId ? String(paymentId) : null,
          payment_ref: paymentRef ? String(paymentRef) : null,
        };
        const saleFields = {
          voucher_id: candidate.code,
          voucher_code: candidate.code,
          plan_id: String(plan.id),
          plan_name: String(plan.name),
          amount: Number(plan.price || 0),
          payment_method: paymentMethod,
          customer_phone: String(senderPhone || ''),
          date: todayBogota,
          notes: `Venta automática Bot WhatsApp (${senderPhone || ''})`,
          created_at: nowIso,
        };
        const queueOp = !candidate.mikrotik_synced
          ? {
              op_id: `CREATE_WSP_${candidate.code}`,
              action: 'create_user',
              code: candidate.code,
              profile_name: profileName,
              speed_limit: String(plan.speed_limit || '2M/3M'),
              duration: String(plan.duration),
              shared_users: Number(plan.shared_users || 1),
              comment: `WSP-SOLD ${senderPhone || ''}`,
              pool_type: 'bot_pool',
              plan_id: String(plan.id),
              plan_name: String(plan.name),
              status: 'pending',
              attempts: 0,
              created_at: nowIso,
            }
          : null;

        try {
          const { deliveryUpdateTime } = await executeAtomicClaimCommit({
            code: candidate.code,
            voucherFields: voucherPatch,
            voucherPrecondition: { updateTime: candidate._updateTime },
            saleFields,
            queueOp,
          });

          enqueuePlanPoolRefill(plan, 1).catch(() => {});

          return {
            code: candidate.code,
            instantReady: Boolean(candidate.mikrotik_synced),
            voucher: { ...candidate, ...voucherPatch },
            deliveryUpdateTime,
          };
        } catch (err) {
          if (err.code === 'PRECONDITION_FAILED' && err.isCandidateConflict) continue;
          throw err;
        }
      }

      // Pool empty: create on demand atomically and trigger pool backfill
      const code = generateRandomCode('WSP-', 5);
      const createdFields = {
        code,
        plan_id: String(plan.id),
        plan_name: String(plan.name),
        duration: String(plan.duration),
        speed_limit: String(plan.speed_limit || '2M/3M'),
        price: Number(plan.price || 0),
        shared_users: Number(plan.shared_users || 1),
        profile_name: profileName,
        batch_id: 'BOT-WSP',
        pool_type: 'bot_pool',
        status: 'sold',
        is_sold: true,
        sold_at: nowIso,
        payment_method: paymentMethod,
        customer_phone: String(senderPhone || ''),
        payment_id: paymentId ? String(paymentId) : null,
        payment_ref: paymentRef ? String(paymentRef) : null,
        mikrotik_synced: false,
        created_at: nowIso,
      };
      const saleFields = {
        voucher_id: code,
        voucher_code: code,
        plan_id: String(plan.id),
        plan_name: String(plan.name),
        amount: Number(plan.price || 0),
        payment_method: paymentMethod,
        customer_phone: String(senderPhone || ''),
        date: todayBogota,
        notes: `Venta automática Bot WhatsApp (${senderPhone || ''})`,
        created_at: nowIso,
      };
      const queueOp = {
        op_id: `CREATE_WSP_${code}`,
        action: 'create_user',
        code,
        profile_name: profileName,
        speed_limit: String(plan.speed_limit || '2M/3M'),
        duration: String(plan.duration),
        shared_users: Number(plan.shared_users || 1),
        comment: `WSP-SOLD ${senderPhone || ''}`,
        pool_type: 'bot_pool',
        plan_id: String(plan.id),
        plan_name: String(plan.name),
        status: 'pending',
        attempts: 0,
        created_at: nowIso,
      };

      const { deliveryUpdateTime } = await executeAtomicClaimCommit({
        code,
        voucherFields: createdFields,
        voucherPrecondition: { exists: false },
        saleFields,
        queueOp,
      });

      enqueuePlanPoolRefill(plan, BOT_POOL_TARGET_PER_PLAN).catch(() => {});

      return { code, instantReady: false, voucher: createdFields, deliveryUpdateTime };
    } catch (err) {
      if (err.code === 'PRECONDITION_FAILED' || err.message === 'DELIVERY_FENCE_LOST') {
        throw err;
      }
      // Con base de datos nunca se inventa un código: el pago queda pendiente y se reintenta hasta entregar una ficha que exista.
      console.error('[FirestoreStore] claimBotPoolVoucherSSOT err:', err.message);
      throw err;
    }
  }

  // SQLite-only fallback (dev / tests)
  const code = generateRandomCode('WSP-', 5);
  if (db) {
    const planIdNum = Number(plan.id) || 1;
    const bInfo = db.prepare(`
      INSERT INTO voucher_batches (plan_id, quantity, prefix, note)
      VALUES (?, 1, 'WSP-', ?)
    `).run(planIdNum, `Bot WhatsApp (${senderPhone})`);
    const vInfo = db.prepare(`
      INSERT INTO vouchers (code, plan_id, batch_id, status, sold_at, mikrotik_synced)
      VALUES (?, ?, ?, 'sold', CURRENT_TIMESTAMP, 0)
    `).run(code, planIdNum, bInfo.lastInsertRowid);
    db.prepare(`
      INSERT INTO sales (voucher_id, plan_id, amount, payment_method, notes)
      VALUES (?, ?, ?, ?, ?)
    `).run(vInfo.lastInsertRowid, planIdNum, Number(plan.price || 0), paymentMethod, `Bot WhatsApp (${senderPhone})`);
  }
  return { code, instantReady: false, voucher: { code } };
}

// -------------------- Portal Activation & Expiration SSOT --------------------

function computeRemainingSeconds(expiresAtIso) {
  if (!expiresAtIso) return 0;
  const diff = Math.floor((new Date(expiresAtIso).getTime() - Date.now()) / 1000);
  return diff > 0 ? diff : 0;
}

async function getVoucherSSOT(code, db = null, { throwOnOutage = false } = {}) {
  const cleanCode = normalizeCode(code);
  if (!cleanCode) return null;

  let firestoreErr = null;
  if (hasServiceAccount()) {
    try {
      const doc = await getDoc(`/vouchers/${encodeURIComponent(cleanCode)}`);
      if (doc) return doc;
    } catch (err) {
      firestoreErr = err;
      console.error('[FirestoreStore] getVoucherSSOT err:', err.message);
    }
  }

  if (db) {
    const row = db.prepare(`
      SELECT v.*, p.duration AS plan_duration, p.speed_limit AS plan_speed,
             p.name AS plan_name, p.profile_name, p.shared_users, p.price AS plan_price
      FROM vouchers v
      LEFT JOIN plans p ON v.plan_id = p.id
      WHERE v.code = ?
    `).get(cleanCode);
    if (row) {
      return {
        ...row,
        duration: row.plan_duration || row.duration,
        speed_limit: row.plan_speed || row.speed_limit,
        price: row.plan_price ?? row.price ?? 0,
        _fromSqlite: true,
      };
    }
  }

  if (firestoreErr && throwOnOutage) {
    const outage = new Error('Base de datos temporalmente no disponible');
    outage.status = 503;
    outage.isQuotaExceeded = Boolean(firestoreErr.isQuotaExceeded);
    throw outage;
  }

  return null;
}

async function activateVoucherSSOT({ code, mac = null, db = null } = {}) {
  const cleanCode = normalizeCode(code);
  if (!cleanCode) {
    return { ok: false, status: 400, error: 'Código de ficha inválido.' };
  }
  const cleanMac = mac ? normalizeMac(mac) : null;

  // Attempt up to 2 tries on Firestore precondition races
  let firestoreOutageErr = null;
  if (hasServiceAccount()) {
    for (let attempt = 0; attempt < 2; attempt++) {
      let v = null;
      try {
        v = await getDoc(`/vouchers/${encodeURIComponent(cleanCode)}`);
      } catch (err) {
        firestoreOutageErr = err;
        console.error('[FirestoreStore] activate read err:', err.message);
        break; // fallback to SQLite only on Firestore outage
      }

      // If missing in Firestore, check SQLite before returning 404
      if (!v && db) {
        const sqlRow = db.prepare(`
          SELECT v.*, p.duration AS plan_duration, p.speed_limit AS plan_speed,
                 p.name AS plan_name, p.profile_name, p.shared_users, p.price AS plan_price
          FROM vouchers v
          LEFT JOIN plans p ON v.plan_id = p.id
          WHERE v.code = ?
        `).get(cleanCode);
        if (sqlRow) {
          v = {
            ...sqlRow,
            duration: sqlRow.plan_duration || sqlRow.duration || '1h',
            speed_limit: sqlRow.plan_speed || sqlRow.speed_limit || '2M/3M',
            price: Number(sqlRow.plan_price ?? sqlRow.price ?? 0),
            _fromSqliteOnly: true,
          };
        }
      }

      if (!v) {
        return { ok: false, status: 404, error: 'Ficha no encontrada. Verifica el código e intenta nuevamente.' };
      }

      if (v.status === 'revoked') {
        return { ok: false, status: 400, error: 'Esta ficha ha sido revocada.' };
      }

      if (v.status === 'expired') {
        return { ok: false, status: 400, error: 'Esta ficha ya ha expirado.' };
      }

      const plans = await getPlansLive({ db });
      const matchedPlan = findPlanForVoucher(plans, v);
      const duration = String(v.duration || matchedPlan?.duration || '1h');
      const speedLimit = String(v.speed_limit || matchedPlan?.speed_limit || '2M/3M');
      const planName = String(v.plan_name || matchedPlan?.name || 'WiFi');
      const price = Number(v.price ?? matchedPlan?.price ?? 0);
      const sharedUsers = Number(v.shared_users ?? matchedPlan?.shared_users ?? 1);
      const profileName = resolveEffectiveProfileName({
        name: planName,
        profile_name: v.profile_name || matchedPlan?.profile_name || 'default',
        speed_limit: speedLimit,
      });

      const needsMikrotikSync = v.mikrotik_synced !== true && v.mikrotik_synced !== 1;

      if (v.status === 'active') {
        if (isVoucherExpiredSSOT(v)) {
          const expNow = new Date().toISOString();
          await setDoc(`/vouchers/${encodeURIComponent(cleanCode)}`, {
            status: 'expired',
            expired_at: expNow,
            expire_reason: 'medianoche_estricta',
          }).catch(() => {});
          return { ok: false, status: 400, error: 'Esta ficha ya ha expirado.' };
        }

        const boundMac = v.mac_address ? normalizeMac(v.mac_address) : '';
        if (boundMac && cleanMac && boundMac !== cleanMac) {
          return { ok: false, status: 403, error: 'Esta ficha ya está vinculada a otro dispositivo.' };
        }
        if (!boundMac && cleanMac) {
          await setDoc(`/vouchers/${encodeURIComponent(cleanCode)}`, { mac_address: cleanMac }).catch(() => {});
        }

        // Valid active session -> ensure user exists on MikroTik if never ACKed, and allow re-login
        if (needsMikrotikSync) {
          await enqueueMikrotikOp({
            op_id: `CREATE_${cleanCode}`,
            action: 'create_user',
            code: cleanCode,
            profile_name: profileName,
            speed_limit: speedLimit,
            duration,
            shared_users: sharedUsers,
            comment: 'Ficha Portal Reingreso',
            plan_id: String(v.plan_id || ''),
            plan_name: planName,
            created_at: new Date().toISOString(),
          }).catch(() => {});
        }

        const remainingSeconds = computeRemainingSeconds(v.expires_at);
        return {
          ok: true,
          reused: true,
          queuedForMikrotik: needsMikrotikSync,
          voucher: {
            code: cleanCode,
            status: 'active',
            plan_name: planName,
            duration,
            speed_limit: speedLimit,
            profile_name: profileName,
            activated_at: v.activated_at,
            expires_at: v.expires_at,
            remainingSeconds,
          },
        };
      }

      if (v.status !== 'available' && v.status !== 'sold') {
        return { ok: false, status: 400, error: 'Esta ficha no está disponible para activación.' };
      }

      const now = new Date();
      const nowIso = now.toISOString();
      const expiresAtIso = computeVoucherExpiryIso(now, duration);

      const updateFields = {
        code: cleanCode,
        status: 'active',
        activated_at: nowIso,
        expires_at: expiresAtIso,
        is_sold: true,
        sold_at: v.sold_at || nowIso,
        plan_id: String(v.plan_id || matchedPlan?.id || ''),
        plan_name: planName,
        duration,
        speed_limit: speedLimit,
        price,
        ...(cleanMac ? { mac_address: cleanMac } : {}),
      };

      try {
        if (v._fromSqliteOnly) {
          await createDoc('vouchers', updateFields, cleanCode);
        } else {
          await setDoc(
            `/vouchers/${encodeURIComponent(cleanCode)}`,
            updateFields,
            v._updateTime ? { merge: true, updateTime: v._updateTime } : { merge: true }
          );
        }
      } catch (err) {
        if (err.code === 'PRECONDITION_FAILED' && attempt === 0) continue;
        throw err;
      }

      // Bill only if transitioning from 'available'
      if (v.status === 'available') {
        await createDoc('sales', {
          voucher_id: cleanCode,
          voucher_code: cleanCode,
          plan_id: String(v.plan_id || matchedPlan?.id || ''),
          plan_name: planName,
          amount: price,
          payment_method: 'activacion_portal',
          date: getBogotaDateStr(now),
          notes: 'Auto-facturación por activación en portal',
          created_at: nowIso,
        }).catch((err) => console.error('[FirestoreStore] sale record err:', err.message));
      }

      if (needsMikrotikSync) {
        await enqueueMikrotikOp({
          op_id: `CREATE_${cleanCode}`,
          action: 'create_user',
          code: cleanCode,
          profile_name: profileName,
          speed_limit: speedLimit,
          duration,
          shared_users: sharedUsers,
          comment: 'Ficha Portal',
          plan_id: String(v.plan_id || ''),
          plan_name: planName,
          created_at: nowIso,
        }).catch(() => {});
      }

      // Mirror in SQLite best-effort
      if (db) {
        try {
          db.prepare(`
            UPDATE vouchers
            SET status = 'active', activated_at = ?, expires_at = ?,
                sold_at = COALESCE(sold_at, ?)
            WHERE code = ?
          `).run(nowIso, expiresAtIso, nowIso, cleanCode);
        } catch (_) { /* ignore */ }
      }

      return {
        ok: true,
        reused: false,
        queuedForMikrotik: needsMikrotikSync,
        voucher: {
          code: cleanCode,
          status: 'active',
          plan_name: planName,
          duration,
          speed_limit: speedLimit,
          profile_name: profileName,
          activated_at: nowIso,
          expires_at: expiresAtIso,
          remainingSeconds: computeRemainingSeconds(expiresAtIso),
        },
      };
    }
  }

  // SQLite-only fallback
  if (!db) {
    return {
      ok: false,
      status: 503,
      errorCode: 'FIRESTORE_UNAVAILABLE',
      error: 'Servicio temporalmente no disponible.',
    };
  }

  const row = db.prepare(`
    SELECT v.*, p.duration, p.speed_limit, p.name AS plan_name,
           p.shared_users, p.profile_name, p.price
    FROM vouchers v
    LEFT JOIN plans p ON v.plan_id = p.id
    WHERE v.code = ?
  `).get(cleanCode);

  if (!row) {
    if (firestoreOutageErr) {
      return {
        ok: false,
        status: 503,
        errorCode: 'FIRESTORE_UNAVAILABLE',
        error: 'Base de datos temporalmente saturada. Intentando validación directa con el router...',
      };
    }
    return { ok: false, status: 404, error: 'Ficha no encontrada. Verifica el código e intenta nuevamente.' };
  }
  if (row.status === 'revoked') {
    return { ok: false, status: 400, error: 'Esta ficha ha sido revocada.' };
  }
  if (row.status === 'expired') {
    return { ok: false, status: 400, error: 'Esta ficha ya ha expirado.' };
  }
  if (row.status === 'active') {
    if (isVoucherExpiredSSOT(row)) {
      db.prepare("UPDATE vouchers SET status = 'expired' WHERE id = ?").run(row.id);
      return { ok: false, status: 400, error: 'Esta ficha ya ha expirado.' };
    }
    return {
      ok: true,
      reused: true,
      voucher: {
        code: cleanCode,
        status: 'active',
        plan_name: row.plan_name || 'WiFi',
        duration: row.duration || '1h',
        speed_limit: row.speed_limit || '2M/3M',
        activated_at: row.activated_at,
        expires_at: row.expires_at,
        remainingSeconds: computeRemainingSeconds(row.expires_at),
      },
    };
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAtIso = computeVoucherExpiryIso(now, row.duration || '1h');
  const prevStatus = row.status;

  db.transaction(() => {
    db.prepare(`
      UPDATE vouchers
      SET status = 'active',
          activated_at = ?,
          expires_at = ?,
          sold_at = COALESCE(sold_at, ?)
      WHERE id = ?
    `).run(nowIso, expiresAtIso, nowIso, row.id);

    if (prevStatus === 'available') {
      db.prepare(`
        INSERT INTO sales (voucher_id, plan_id, amount, payment_method, notes)
        VALUES (?, ?, ?, 'activacion_portal', 'Auto-facturación por activación en portal')
      `).run(row.id, row.plan_id, row.price || 0);
    }

    // Firestore no se enteró: offline-sales.js la registra cuando la base vuelva a responder.
    if (hasServiceAccount()) {
      db.prepare(`
        INSERT OR IGNORE INTO offline_activations (code, activated_at, expires_at, mac, was_available)
        VALUES (?, ?, ?, ?, ?)
      `).run(cleanCode, nowIso, expiresAtIso, cleanMac || '', prevStatus === 'available' ? 1 : 0);
    }

    if (cleanMac) {
      db.prepare("UPDATE wa_trials SET attempts = 0, blocked = 0, unblocked = 1, updated_at = datetime('now') WHERE mac = ?").run(cleanMac);
    }
  })();

  return {
    ok: true,
    reused: false,
    voucher: {
      code: cleanCode,
      status: 'active',
      plan_name: row.plan_name || 'WiFi',
      duration: row.duration || '1h',
      speed_limit: row.speed_limit || '2M/3M',
      activated_at: nowIso,
      expires_at: expiresAtIso,
      remainingSeconds: computeRemainingSeconds(expiresAtIso),
    },
  };
}

async function expireStaleVouchersSSOT(db = null, { skipFirestore = false } = {}) {
  const now = new Date();
  const nowIso = now.toISOString();
  const expiredCodes = [];

  if (db) {
    try {
      const candidates = db.prepare(`
        SELECT id, code, activated_at, expires_at, status, mikrotik_synced
        FROM vouchers
        WHERE status = 'active'
      `).all();
      const stale = candidates.filter((v) => isVoucherExpiredSSOT(v, now));
      if (stale.length > 0) {
        const upd = db.prepare("UPDATE vouchers SET status = 'expired' WHERE id = ?");
        db.transaction(() => {
          for (const v of stale) {
            upd.run(v.id);
            expiredCodes.push(v.code);
          }
        })();
        for (const v of stale) {
          if (v.mikrotik_synced) {
            await enqueueMikrotikOp({
              op_id: `REMOVE_${v.code}`,
              action: 'remove_user',
              code: v.code,
              created_at: nowIso,
            }).catch(() => {});
          }
        }
      }
    } catch (err) {
      console.error('[FirestoreStore] SQLite expire check err:', err.message);
    }
  }

  if (hasServiceAccount() && !skipFirestore && !isFirestoreBackgroundPaused()) {
    try {
      const activeDocs = await runQuery({
        from: [{ collectionId: 'vouchers' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'status' },
            op: 'EQUAL',
            value: { stringValue: 'active' },
          },
        },
        limit: 200,
      });

      const staleFs = activeDocs.filter((v) => isVoucherExpiredSSOT(v, now));
      for (const v of staleFs) {
        await setDoc(`/vouchers/${encodeURIComponent(v.code)}`, {
          status: 'expired',
          expired_at: nowIso,
          expire_reason: 'medianoche_o_tiempo',
        }).catch(() => {});
        if (!expiredCodes.includes(v.code)) expiredCodes.push(v.code);
        await enqueueMikrotikOp({
          op_id: `REMOVE_${v.code}`,
          action: 'remove_user',
          code: v.code,
          created_at: nowIso,
        }).catch(() => {});
      }
    } catch (err) {
      console.error('[FirestoreStore] Firestore expire check err:', err.message);
    }
  }

  return expiredCodes;
}

// -------------------- Temporary Payment Pass (Replaces Trial Bypass) --------------------

async function getWaTrialStatusSSOT({ mac, db = null, strict = false, reference = null } = {}) {
  const cleanMac = normalizeMac(mac);
  const settings = await getSettingsLive({ db }).catch(() => ({}));
  const policy = getTrialPolicy(settings);
  const unused = {
    attempts: 0,
    remaining: policy.maxAttempts,
    maxAttempts: policy.maxAttempts,
    durationMinutes: policy.durationMinutes,
    blocked: false,
    inProgress: false,
  };
  if (!cleanMac) return unused;
  const now = new Date();
  const today = getBogotaDateStr(now);

  if (hasServiceAccount()) {
    try {
      const doc = await getDoc('/wa_trials/' + encodeURIComponent(cleanMac));
      if (doc?.last_date !== today) return unused;
      const attempts = Number(doc.attempts || 0);
      const blocked = attempts >= policy.maxAttempts;
      let inProgress = false;
      let checkoutReady = false;
      const hasEffectiveExpiry = Boolean(doc.temp_expires_at && Date.parse(doc.temp_expires_at) > now.getTime());
      const hasPendingWindow = Boolean(!doc.temp_expires_at && doc.pending_deadline_at && Date.parse(doc.pending_deadline_at) > now.getTime());
      if (attempts > 0 && CHECKOUT_CODE.test(doc.temp_code || '') && (hasEffectiveExpiry || hasPendingWindow)) {
        const pass = await getDoc('/payment_pass_pool/' + doc.temp_code);
        inProgress = !pass?.ended_at;
        checkoutReady = Boolean(inProgress && reference && doc.payment_reference === reference &&
          pass?.mikrotik_synced && pass.payment_reference === reference && pass.mac_address === cleanMac);
      }
      const expiresAt = hasEffectiveExpiry ? doc.temp_expires_at : null;
      const remainingSeconds = expiresAt ? Math.max(0, Math.floor((Date.parse(expiresAt) - now.getTime()) / 1000)) : null;
      return {
        attempts,
        remaining: Math.max(0, policy.maxAttempts - attempts),
        maxAttempts: policy.maxAttempts,
        durationMinutes: policy.durationMinutes,
        blocked,
        inProgress,
        checkoutReady,
        loginConfirmed: Boolean(doc.login_confirmed_at),
        paymentReference: doc.payment_reference || null,
        ...(inProgress && expiresAt ? { expiresAt, remainingSeconds } : {}),
      };
    } catch (err) {
      if (strict) throw err;
      console.error('[FirestoreStore] getWaTrialStatus err:', err.message);
    }
  }

  const row = db?.prepare('SELECT attempts FROM wa_trials WHERE mac = ? AND date_str = ?').get(cleanMac, today);
  if (!row) return unused;
  const attempts = Number(row.attempts || 0);
  return {
    attempts,
    remaining: Math.max(0, policy.maxAttempts - attempts),
    maxAttempts: policy.maxAttempts,
    durationMinutes: policy.durationMinutes,
    blocked: attempts >= policy.maxAttempts,
    inProgress: false,
  };
}

async function endPaymentPassSSOT({ mac, paidCode, paidAt, reference }) {
  if (!hasServiceAccount()) return true;

  const trial = await getDoc(`/wa_trials/${encodeURIComponent(mac)}`);
  const passCode = trial?.temp_code;
  if (!PAY_PASS_END_OP.test('END_PAY_' + passCode)) return true;

  const pass = await getDoc(`/payment_pass_pool/${passCode}`);
  if (!pass || pass.status !== 'claimed' || pass.mac_address !== mac || pass.ended_at) return true;
  if (pass.payment_reference) {
    if (!paidCode && pass.payment_reference !== reference) return true;
  } else if (!paidCode || Date.parse(trial.last_attempt_at) > Date.parse(paidAt)) {
    return true;
  }

  const opId = `END_PAY_${passCode}`;
  if (!_queueState.ops.has(opId)) {
    await enqueueMikrotikOp({
      op_id: opId,
      action: 'end_pay_pass',
      code: passCode,
      paid_code: paidCode,
      mac,
    });
  }
  return false;
}

async function requestTempPaymentPassSSOT({ mac, reference, linkExpiresAt, db = null }) {
  const settings = await getSettingsLive({ db });
  if (['0', 0, 'false', false].includes(settings.online_purchase_active)) {
    return { allowed: false, status: 403, error: 'La compra en línea está pausada. Puedes comprar en una caseta.' };
  }
  if (!hasServiceAccount()) {
    return { allowed: false, status: 503, error: 'El acceso temporal de pago no está disponible.' };
  }

  const policy = getTrialPolicy(settings);
  const now = new Date();
  const today = getBogotaDateStr(now);
  const trialPath = '/wa_trials/' + encodeURIComponent(mac);
  let trial = await getDoc(trialPath);
  const linkDeadline = Date.parse(linkExpiresAt);
  const sameDay = trial?.last_date === today;
  const attempts = sameDay ? Number(trial.attempts || 0) : 0;
  if (!sameDay && trial?.payment_reference === reference) {
    return { allowed: false, status: 410, reason: 'CHECKOUT_LINK_EXPIRED', error: 'El enlace corresponde al día anterior. Elige un plan para usar tu intento de hoy.' };
  }
  const hasEffectivePass = Boolean(trial?.temp_expires_at && Date.parse(trial.temp_expires_at) > now.getTime());
  const hasPendingPass = Boolean(!trial?.temp_expires_at && trial?.pending_deadline_at && Date.parse(trial.pending_deadline_at) > now.getTime());
  const hasActivePass = attempts > 0 && (hasEffectivePass || hasPendingPass) &&
    CHECKOUT_CODE.test(trial.temp_code || '');
  let pass = hasActivePass ? await getDoc('/payment_pass_pool/' + trial.temp_code) : null;

  if (hasActivePass && !pass?.ended_at) {
    if (trial.payment_reference !== reference) {
      return { allowed: false, status: 409, reason: 'PAYMENT_IN_PROGRESS', error: 'Ya hay un pago en curso para este equipo. Usa «Consultar mi pago».' };
    }
  } else {
    if (attempts >= policy.maxAttempts) {
      return { allowed: false, status: 403, reason: 'PAY_AT_KIOSK', error: 'Tus intentos de hoy terminaron. Compra tu ficha en una de las casetas disponibles.' };
    }
    if (Number.isFinite(linkDeadline) && linkDeadline <= now.getTime()) {
      return { allowed: false, status: 410, reason: 'CHECKOUT_LINK_EXPIRED', error: 'El enlace venció antes de iniciar el pago. Vuelve a elegir tu plan.' };
    }

    const pendingDeadline = new Date(Math.min(
      now.getTime() + policy.ttlMs + 120_000,
      getBogotaMidnightMs(now) + 1,
      Number.isFinite(linkDeadline) ? linkDeadline : Infinity
    )).toISOString();

    trial = await setDoc(trialPath, {
      attempts: attempts + 1,
      blocked: (attempts + 1) >= policy.maxAttempts,
      unblocked: false,
      last_date: today,
      last_attempt_at: now.toISOString(),
      payment_reference: reference,
      temp_code: generateRandomCode('P', 10),
      temp_ttl_ms: policy.ttlMs,
      login_confirmed_at: null,
      temp_expires_at: null,
      pending_deadline_at: pendingDeadline,
    }, trial?._updateTime ? { updateTime: trial._updateTime } : { exists: false });
    pass = null;
  }

  const code = trial.temp_code;
  if (!pass) {
    try {
      pass = await createDoc('payment_pass_pool', {
        code,
        status: 'claimed',
        mac_address: mac,
        payment_reference: reference,
        mikrotik_synced: false,
        claimed_at: trial.last_attempt_at,
      }, code);
    } catch (err) {
      if (err.code !== 'PRECONDITION_FAILED') throw err;
      pass = await getDoc('/payment_pass_pool/' + code);
    }
  }
  if (pass?.mac_address !== mac || pass.payment_reference !== reference || pass.ended_at) {
    return { allowed: false, status: 409, error: 'No se pudo reservar el acceso de este pago.' };
  }

  const opId = 'CHECKOUT_' + code;
  if (!pass.mikrotik_synced && !_queueState.ops.has(opId)) {
    await enqueueMikrotikOp({
      op_id: opId,
      action: 'prepare_checkout_user',
      code,
      mac,
      expires_at: trial.temp_expires_at || trial.pending_deadline_at,
    });
  }

  return {
    allowed: true,
    tempCode: code,
    ready: Boolean(pass.mikrotik_synced),
    // Antes de entrar todavía no hay vencimiento efectivo: se informa el límite de la reserva. El portal exige una fecha futura para abrir el pago.
    expiresAt: trial.temp_expires_at || trial.pending_deadline_at || null,
    loginConfirmed: Boolean(trial.login_confirmed_at),
  };
}

/**
 * Inicia el contador efectivo de cortesía únicamente cuando:
 * 1) El pase existe, pertenece a la MAC solicitante y no ha sido cerrado.
 * 2) El MikroTik confirmó el aprovisionamiento del pase (mikrotik_synced === true).
 * 3) La reserva temporal no ha vencido (pending_deadline_at > ahora).
 * Idempotente y con precondición de escritura en Firestore.
 */
async function confirmTrialLoginSSOT({ mac, reference = null, db = null } = {}) {
  const cleanMac = normalizeMac(mac);
  if (!cleanMac || !hasServiceAccount()) return { ok: false, status: 400 };
  const trialPath = '/wa_trials/' + encodeURIComponent(cleanMac);
  const trial = await getDoc(trialPath);
  if (!trial || !CHECKOUT_CODE.test(trial.temp_code || '')) return { ok: false, status: 404 };
  if (reference && trial.payment_reference && trial.payment_reference !== reference) return { ok: false, status: 409 };

  const pass = await getDoc('/payment_pass_pool/' + trial.temp_code);
  if (!pass || pass.mac_address !== cleanMac || pass.ended_at) {
    return { ok: false, status: 409, error: 'El pase no pertenece a este dispositivo o ya finalizó.' };
  }
  if (!pass.mikrotik_synced) {
    return { ok: false, status: 409, pending: true, error: 'El MikroTik aún no confirma el aprovisionamiento del pase.' };
  }
  if (!pass.active_confirmed_at) {
    return { ok: false, status: 409, pending: true, error: 'Esperando confirmación de primera conexión desde el MikroTik.' };
  }

  if (trial.login_confirmed_at && trial.temp_expires_at) {
    return {
      ok: true,
      alreadyConfirmed: true,
      expiresAt: trial.temp_expires_at,
      remainingSeconds: Math.max(0, Math.floor((Date.parse(trial.temp_expires_at) - Date.now()) / 1000)),
    };
  }

  const now = new Date();
  const pendingDeadline = Date.parse(trial.pending_deadline_at);
  if (Number.isFinite(pendingDeadline) && pendingDeadline <= now.getTime()) {
    return { ok: false, status: 410, error: 'La reserva temporal expiró antes de confirmar acceso.' };
  }

  const settings = await getSettingsLive({ db }).catch(() => ({}));
  const policy = getTrialPolicy(settings);
  const ttlMs = Number(trial.temp_ttl_ms) > 0 ? Number(trial.temp_ttl_ms) : policy.ttlMs;
  const routerActiveMs = Date.parse(pass.active_confirmed_at);
  const maxAllowedMs = Number.isFinite(pendingDeadline) ? pendingDeadline : (routerActiveMs + ttlMs);
  const expiresAt = new Date(Math.min(routerActiveMs + ttlMs, maxAllowedMs, getBogotaMidnightMs(now) + 1)).toISOString();

  await setDoc(trialPath, {
    login_confirmed_at: now.toISOString(),
    temp_expires_at: expiresAt,
  }, trial._updateTime ? { updateTime: trial._updateTime } : undefined);

  return {
    ok: true,
    alreadyConfirmed: false,
    expiresAt,
    remainingSeconds: Math.max(0, Math.floor((Date.parse(expiresAt) - now.getTime()) / 1000)),
  };
}

// -------------------- WhatsApp Payments, Strikes & Complaints SSOT --------------------

async function hasDuplicateTransactionRefSSOT({ refCode, db = null } = {}) {
  const cleanRef = String(refCode || '').trim().toUpperCase();
  if (!cleanRef || cleanRef.length < 3) return null;

  if (db) {
    try {
      const local = db.prepare(
        'SELECT id, created_at FROM whatsapp_payments WHERE reference_number = ? LIMIT 1'
      ).get(cleanRef);
      if (local) return local;
    } catch (_) { /* ignore */ }
  }

  if (hasServiceAccount()) {
    try {
      const doc = await getDoc(`/whatsapp_payments/${encodeURIComponent(cleanRef)}`);
      if (doc) {
        return {
          id: cleanRef,
          created_at: doc.created_at || 'fecha registrada',
        };
      }
    } catch (err) {
      console.error('[FirestoreStore] hasDuplicateRef err:', err.message);
    }
  }
  return null;
}

async function recordWhatsappPaymentSSOT(paymentObj, db = null) {
  const cleanRef = String(paymentObj.reference_number || paymentObj.id || '').trim().toUpperCase();
  const docId = cleanRef || `wp_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const nowIso = paymentObj.created_at || new Date().toISOString();

  if (hasServiceAccount()) {
    await setDoc(`/whatsapp_payments/${encodeURIComponent(docId)}`, {
      reference_number: cleanRef || docId,
      platform: String(paymentObj.platform || 'Daviplata/Bre-B'),
      sender_phone: String(paymentObj.sender_phone || ''),
      amount: Number(paymentObj.amount || 0),
      destination: String(paymentObj.destination || ''),
      voucher_code: String(paymentObj.voucher_code || ''),
      plan_name: String(paymentObj.plan_name || ''),
      created_at: nowIso,
    }, { merge: false }).catch((err) => console.error('[FirestoreStore] recordWhatsappPayment err:', err.message));
  }

  if (db) {
    try {
      db.prepare(`
        INSERT INTO whatsapp_payments (
          reference_number, platform, sender_phone, amount, destination,
          voucher_id, plan_id, raw_analysis
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        cleanRef || docId,
        String(paymentObj.platform || 'Daviplata/Bre-B'),
        String(paymentObj.sender_phone || ''),
        Number(paymentObj.amount || 0),
        String(paymentObj.destination || ''),
        Number(paymentObj.sqlite_voucher_id) || null,
        Number(paymentObj.sqlite_plan_id) || null,
        String(paymentObj.raw_analysis || '{}')
      );
    } catch (_) { /* ignore */ }
  }
  return { id: docId, reference_number: cleanRef || docId, created_at: nowIso };
}

async function getStrikesSSOT(phone, db = null) {
  const cleanPhone = normalizePhone(phone);
  if (!cleanPhone) return { strikes: 0, blocked_until: null, blocked: false, last_reason: '' };

  if (hasServiceAccount()) {
    try {
      const doc = await getDoc(`/whatsapp_strikes/${encodeURIComponent(cleanPhone)}`);
      if (doc) {
        const blocked = Boolean(doc.blocked_until && new Date(doc.blocked_until).getTime() > Date.now());
        return {
          strikes: Number(doc.strikes || 0),
          blocked_until: doc.blocked_until || null,
          blocked,
          last_reason: String(doc.last_reason || ''),
        };
      }
      return { strikes: 0, blocked_until: null, blocked: false, last_reason: '' };
    } catch (err) {
      console.error('[FirestoreStore] getStrikes err:', err.message);
    }
  }

  if (db) {
    const row = db.prepare('SELECT strikes, blocked_until, last_reason FROM whatsapp_strikes WHERE phone = ?').get(cleanPhone);
    if (row) {
      const blocked = Boolean(row.blocked_until && new Date(row.blocked_until).getTime() > Date.now());
      return {
        strikes: row.strikes || 0,
        blocked_until: row.blocked_until || null,
        blocked,
        last_reason: String(row.last_reason || ''),
      };
    }
  }
  return { strikes: 0, blocked_until: null, blocked: false, last_reason: '' };
}

async function recordStrikeSSOT(phone, db = null, threshold = 3, reason = '') {
  const cleanPhone = normalizePhone(phone);
  if (!cleanPhone) return { strikes: 0, blocked: false, blockedUntil: null };

  const cur = await getStrikesSSOT(cleanPhone, db);
  const newStrikes = cur.strikes + 1;
  const shouldBlock = newStrikes >= threshold;
  const blockedUntil = shouldBlock ? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() : null;
  const nowIso = new Date().toISOString();
  const cleanReason = String(reason || '').slice(0, 200);

  if (hasServiceAccount()) {
    await setDoc(`/whatsapp_strikes/${encodeURIComponent(cleanPhone)}`, {
      phone: cleanPhone,
      strikes: newStrikes,
      blocked_until: blockedUntil,
      last_reason: cleanReason,
      updated_at: nowIso,
    }).catch((err) => console.error('[FirestoreStore] recordStrike err:', err.message));
  }

  if (db) {
    try {
      db.prepare(`
        INSERT INTO whatsapp_strikes (phone, strikes, blocked_until, last_reason, updated_at)
        VALUES (?, ?, ?, ?, datetime('now'))
        ON CONFLICT(phone) DO UPDATE SET
          strikes = excluded.strikes,
          blocked_until = excluded.blocked_until,
          last_reason = excluded.last_reason,
          updated_at = datetime('now')
      `).run(cleanPhone, newStrikes, blockedUntil, cleanReason);
    } catch (_) { /* ignore */ }
  }

  return { strikes: newStrikes, blocked: shouldBlock, isBlocked: shouldBlock, blockedUntil };
}

async function clearStrikesSSOT(phone, db = null) {
  const cleanPhone = normalizePhone(phone);
  if (!cleanPhone) return;

  if (hasServiceAccount()) {
    await setDoc(`/whatsapp_strikes/${encodeURIComponent(cleanPhone)}`, {
      phone: cleanPhone,
      strikes: 0,
      blocked_until: null,
      last_reason: 'Pago exitoso verificado',
      updated_at: new Date().toISOString(),
    }).catch(() => {});
  }
  if (db) {
    try {
      db.prepare("UPDATE whatsapp_strikes SET strikes = 0, blocked_until = NULL, last_reason = 'Pago exitoso verificado', updated_at = datetime('now') WHERE phone = ?").run(cleanPhone);
    } catch (_) { /* ignore */ }
  }
}

async function persistManualBatchToFirestore({ batchId, plan, codes = [], createdBy = null, note = '' } = {}) {
  if (!hasServiceAccount() || !batchId || !Array.isArray(codes) || codes.length === 0) return false;
  if (codes.length > 400) {
    throw new Error('Lote excede el máximo atómico de 400 fichas por operación');
  }
  const nowIso = new Date().toISOString();
  const profileName = resolveEffectiveProfileName(plan);
  const writes = [
    {
      update: {
        name: getDocumentResourceName(`voucher_batches/${encodeURIComponent(String(batchId))}`),
        fields: toFirestoreFields({
          batch_id: String(batchId),
          plan_id: String(plan.id),
          plan_name: String(plan.name),
          quantity: codes.length,
          note: String(note || ''),
          created_by: createdBy ? String(createdBy) : null,
          created_at: nowIso,
        }),
      },
      currentDocument: { exists: false },
    },
    ...codes.map((code) => ({
      update: {
        name: getDocumentResourceName(`vouchers/${encodeURIComponent(String(code))}`),
        fields: toFirestoreFields({
          code: String(code),
          password: String(code),
          plan_id: String(plan.id),
          plan_name: String(plan.name),
          duration: String(plan.duration),
          speed_limit: String(plan.speed_limit || '2M/3M'),
          price: Number(plan.price || 0),
          shared_users: Number(plan.shared_users || 1),
          profile_name: profileName,
          batch_id: String(batchId),
          pool_type: 'manual_batch',
          status: 'available',
          is_sold: false,
          mikrotik_synced: false,
          created_at: nowIso,
        }),
      },
      currentDocument: { exists: false },
    })),
  ];

  const res = await commitWrites(writes);
  if (!res.ok) {
    throw new Error(`persistManualBatchToFirestore commit failed (${res.status})`);
  }
  return true;
}

async function persistManualSaleToFirestore({ voucher, amount, paymentMethod = 'cash', sellerId = null, notes = '' } = {}) {
  if (!hasServiceAccount() || !voucher?.code) return false;
  const nowIso = new Date().toISOString();
  const todayBogota = getBogotaDateStr();
  const saleId = `SALE_MANUAL_${voucher.code}`;
  const voucherPath = `/vouchers/${encodeURIComponent(voucher.code)}`;
  const remoteVoucher = await getDoc(voucherPath);

  if (remoteVoucher && remoteVoucher.status !== 'available') {
    const err = new Error(`La ficha ${voucher.code} ya no está disponible en Firestore (estado: ${remoteVoucher.status})`);
    err.code = 'PRECONDITION_FAILED';
    throw err;
  }

  const voucherFields = remoteVoucher
    ? {
        status: 'sold',
        is_sold: true,
        sold_at: nowIso,
        payment_method: String(paymentMethod || 'cash'),
        sold_by: sellerId ? String(sellerId) : null,
      }
    : {
        code: voucher.code,
        password: voucher.code,
        plan_id: String(voucher.plan_id),
        status: 'sold',
        is_sold: true,
        sold_at: nowIso,
        payment_method: String(paymentMethod || 'cash'),
        sold_by: sellerId ? String(sellerId) : null,
        mikrotik_synced: Boolean(voucher.mikrotik_synced),
        created_at: voucher.created_at || nowIso,
      };

  const voucherWrite = {
    update: {
      name: getDocumentResourceName(`vouchers/${encodeURIComponent(voucher.code)}`),
      fields: toFirestoreFields(voucherFields),
    },
    currentDocument: remoteVoucher ? { updateTime: remoteVoucher._updateTime } : { exists: false },
  };
  if (remoteVoucher) {
    voucherWrite.updateMask = { fieldPaths: Object.keys(voucherFields) };
  }

  const writes = [
    voucherWrite,
    {
      update: {
        name: getDocumentResourceName(`sales/${encodeURIComponent(saleId)}`),
        fields: toFirestoreFields({
          voucher_id: voucher.code,
          voucher_code: voucher.code,
          plan_id: String(voucher.plan_id),
          amount: Number(amount ?? voucher.price ?? 0),
          payment_method: String(paymentMethod || 'cash'),
          seller_id: sellerId ? String(sellerId) : null,
          notes: String(notes || ''),
          date: todayBogota,
          created_at: nowIso,
        }),
      },
      currentDocument: { exists: false },
    },
  ];
  const res = await commitWrites(writes);
  if (!res.ok) {
    if (res.status === 409 || res.status === 400 || res.status === 412) {
      const err = new Error('PRECONDITION_FAILED: venta o ficha modificada concurrentemente');
      err.code = 'PRECONDITION_FAILED';
      throw err;
    }
    throw new Error(`persistManualSaleToFirestore commit failed (${res.status})`);
  }
  return true;
}

let _sqliteRebuildDone = false;
let _sqliteRebuildPromise = null;

/**
 * Traduce el identificador de plan de Firestore (texto) al id numérico local, que exige la clave foránea.
 * Reutiliza el plan local equivalente o lo crea. Una referencia desconocida va a un plan inactivo sin perfil,
 * para que nunca se aprovisione en el router con un plan equivocado.
 */
function buildLocalPlanResolver(db, remotePlans) {
  const byId = db.prepare('SELECT id FROM plans WHERE id = ?');
  const byShape = db.prepare('SELECT id FROM plans WHERE name = ? COLLATE NOCASE AND duration = ? AND price = ?');
  const insert = db.prepare(`
    INSERT INTO plans (name, duration, speed_limit, price, shared_users, profile_name, is_active)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const refresh = db.prepare('UPDATE plans SET speed_limit = ?, profile_name = ? WHERE id = ?');
  const map = new Map();
  for (const p of remotePlans) {
    const name = String(p.name || '').trim();
    if (!name) continue;
    const duration = String(p.duration || '1h');
    const price = Math.max(0, Number(p.price || 0));
    const speed = String(p.speed_limit || '2M/3M');
    const profile = String(p.profile_name || 'default');
    const numeric = /^\d+$/.test(String(p._id)) ? byId.get(Number(p._id)) : null;
    let local = numeric || byShape.get(name, duration, price);
    if (local) {
      refresh.run(speed, profile, local.id);
    } else {
      local = { id: insert.run(name, duration, speed, price, Math.max(1, Number(p.shared_users || 1)), profile, Number(p.is_active ?? 1) ? 1 : 0).lastInsertRowid };
    }
    map.set(String(p._id), Number(local.id));
  }
  let unknownId = null;
  return (ref) => {
    const key = String(ref ?? '');
    if (map.has(key)) return map.get(key);
    if (/^\d+$/.test(key) && byId.get(Number(key))) return Number(key);
    if (unknownId === null) {
      const label = '(plan no identificado)';
      const row = byShape.get(label, '1h', 0);
      unknownId = Number(row ? row.id : insert.run(label, '1h', '', 0, 1, 'default', 0).lastInsertRowid);
    }
    return unknownId;
  };
}

async function rebuildSqliteCacheFromFirestore(db) {
  if (!db || !hasServiceAccount() || isFirestoreQuotaBackoffActive()) return { rebuilt: false };

  let restored = { admins: 0, batches: 0, vouchers: 0, sales: 0, bindings: 0, removals: 0, audits: 0 };
  try {
    // Siempre se leen todas las colecciones: así se recuperan las filas que falten en tablas parcialmente pobladas.
    const [plans, admins, batches, vouchers, sales, bindings, removals, audits] = await Promise.all([
      listCollection('plans', 100),
      listCollection('admins', 50),
      listCollection('voucher_batches', 200),
      listCollection('vouchers', 500),
      listCollection('sales', 500),
      listCollection('ip_bindings', 200),
      listCollection('pending_removals', 100),
      listCollection('admin_audit_log', 200),
    ]);
    const localPlanId = buildLocalPlanResolver(db, plans);

    if (admins.length) {
      const insAdmin = db.prepare(`
        INSERT INTO admins (username, password, full_name, role, is_active)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(username) DO UPDATE SET
          password = excluded.password,
          full_name = excluded.full_name,
          role = excluded.role,
          is_active = excluded.is_active
      `);
      for (const a of admins) {
        if (!a.username || !a.password) continue;
        const r = insAdmin.run(a.username, a.password, a.full_name || a.username, a.role || 'admin', a.is_active ? 1 : 0);
        if (r.changes > 0) restored.admins += 1;
      }
    }

    if (batches.length) {
      const insBatch = db.prepare(`
        INSERT OR IGNORE INTO voucher_batches (id, plan_id, quantity, prefix, note, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const b of batches) {
        const rawId = String(b.batch_id || b._id || '');
        if (!/^\d+$/.test(rawId)) continue;
        const numId = parseInt(rawId, 10);
        const r = insBatch.run(numId, localPlanId(b.plan_id), Number(b.quantity || 1), b.prefix || '', b.note || '', b.created_at || new Date().toISOString());
        if (r.changes > 0) restored.batches += 1;
      }
    }

    if (vouchers.length) {
      const insVoucher = db.prepare(`
        INSERT OR IGNORE INTO vouchers (code, plan_id, batch_id, status, sold_at, activated_at, expires_at, payment_method, mikrotik_synced, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const findBatch = db.prepare('SELECT id FROM voucher_batches WHERE id = ?');
      for (const v of vouchers) {
        if (!v.code) continue;
        const rawBatch = /^\d+$/.test(String(v.batch_id || '')) ? parseInt(v.batch_id, 10) : null;
        const batchNum = rawBatch && findBatch.get(rawBatch) ? rawBatch : null;
        const r = insVoucher.run(
          v.code,
          localPlanId(v.plan_id),
          batchNum,
          v.status || 'available',
          v.sold_at || null,
          v.activated_at || null,
          v.expires_at || null,
          v.payment_method || 'efectivo',
          // Fichas históricas sin el campo no se reaprovisionan en masa; solo `false` explícito queda pendiente.
          v.mikrotik_synced === false ? 0 : 1,
          v.created_at || new Date().toISOString()
        );
        if (r.changes > 0) restored.vouchers += 1;
      }
    }

    if (sales.length) {
      const insSale = db.prepare(`
        INSERT OR IGNORE INTO sales (voucher_id, plan_id, amount, payment_method, notes, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      const findVid = db.prepare('SELECT id FROM vouchers WHERE code = ?');
      const existingSale = db.prepare('SELECT id FROM sales WHERE voucher_id = ?');
      for (const s of sales) {
        const vRow = s.voucher_code ? findVid.get(s.voucher_code) : null;
        if (!vRow) continue;
        if (existingSale.get(vRow.id)) continue;
        const r = insSale.run(vRow.id, localPlanId(s.plan_id), Number(s.amount || 0), s.payment_method || 'cash', s.notes || '', s.created_at || new Date().toISOString());
        if (r.changes > 0) restored.sales += 1;
      }
    }

    if (bindings.length) {
      const insBind = db.prepare(`
        INSERT OR IGNORE INTO ip_bindings (mac_address, comment, type, address, server, is_active, mikrotik_synced, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const b of bindings) {
        if (!b.mac_address) continue;
        const r = insBind.run(b.mac_address, b.comment || '', b.type || 'bypassed', b.address || '', b.server || 'all', b.is_active ? 1 : 0, b.mikrotik_synced === false ? 0 : 1, b.created_at || new Date().toISOString());
        if (r.changes > 0) restored.bindings += 1;
      }
    }

    if (removals.length) {
      const insRem = db.prepare('INSERT OR IGNORE INTO pending_removals (mac_address, created_at) VALUES (?, ?)');
      const hasRem = db.prepare('SELECT 1 FROM pending_removals WHERE mac_address = ?');
      for (const rem of removals) {
        if (!rem.mac_address || hasRem.get(rem.mac_address)) continue;
        const r = insRem.run(rem.mac_address, rem.created_at || new Date().toISOString());
        if (r.changes > 0) restored.removals += 1;
      }
    }

    if (audits.length) {
      const insAudit = db.prepare(`
        INSERT OR IGNORE INTO admin_audit_log (admin_user, action, target, details, created_at)
        VALUES (?, ?, ?, ?, ?)
      `);
      const hasAudit = db.prepare('SELECT 1 FROM admin_audit_log WHERE admin_user = ? AND action = ? AND target = ? AND created_at = ?');
      for (const a of audits) {
        if (!a.action || (a.created_at && hasAudit.get(a.admin_user || 'admin', a.action, a.target || '', a.created_at))) continue;
        const r = insAudit.run(a.admin_user || 'admin', a.action, a.target || '', a.details || '', a.created_at || new Date().toISOString());
        if (r.changes > 0) restored.audits += 1;
      }
    }

    _sqliteRebuildDone = true;
    return { rebuilt: true, restored };
  } catch (err) {
    _sqliteRebuildDone = false;
    console.warn('[FirestoreStore] rebuildSqliteCacheFromFirestore error:', err.message);
    return { rebuilt: false, error: err.message };
  }
}

async function ensureSqliteRebuilt(db) {
  if (_sqliteRebuildDone || !hasServiceAccount()) return { rebuilt: true };
  if (!_sqliteRebuildPromise) {
    _sqliteRebuildPromise = rebuildSqliteCacheFromFirestore(db).finally(() => {
      _sqliteRebuildPromise = null;
    });
  }
  return _sqliteRebuildPromise;
}

module.exports = {
  REGEX_CODE,
  REGEX_MAC,
  REGEX_PROFILE,
  REGEX_DURATION,
  REGEX_SPEED,
  BOT_POOL_TARGET_PER_PLAN,
  MAX_PENDING_OPS_PER_BATCH,
  PAYMENT_ACCESS_ATTEMPTS,
  normalizeCode,
  normalizeMac,
  normalizePhone,
  generateRandomCode,
  hasQueuedOp,
  resolveEffectiveProfileName,
  computeVoucherExpiryIso,
  isVoucherExpiredSSOT,
  decodeDoc,
  getDoc,
  setDoc,
  createDoc,
  deleteDoc,
  runQuery,
  listCollection,
  invalidateSettingsCache,
  invalidatePlansCache,
  invalidateKiosksCache,
  getSettingsLive,
  updateSettingsLive,
  getPlansLive,
  findPlanForVoucher,
  getKiosksLive,
  readConfiguredKiosks,
  enqueueMikrotikOp,
  getPendingMikrotikOps,
  ackMikrotikOps,
  ensurePoolsStocked,
  findClaimedVoucherForPayment,
  ensurePostClaimSideEffects,
  claimBotPoolVoucherSSOT,
  getVoucherSSOT,
  activateVoucherSSOT,
  expireStaleVouchersSSOT,
  getWaTrialStatusSSOT,
  requestTempPaymentPassSSOT,
  confirmTrialLoginSSOT,
  getTrialPolicy,
  endPaymentPassSSOT,
  hasDuplicateTransactionRefSSOT,
  recordWhatsappPaymentSSOT,
  getStrikesSSOT,
  recordStrikeSSOT,
  clearStrikesSSOT,
  cleanupOldSyncBatches,
  persistManualBatchToFirestore,
  persistManualSaleToFirestore,
  rebuildSqliteCacheFromFirestore,
  ensureSqliteRebuilt,
};
