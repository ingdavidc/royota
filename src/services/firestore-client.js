/**
 * src/services/firestore-client.js
 * ─────────────────────────────────────────────────────────────
 * Cliente REST autenticado hacia Cloud Firestore usando Cuenta de
 * Servicio de Google Cloud (FIREBASE_SERVICE_ACCOUNT).
 *
 * Permite cerrar las reglas de Firestore (`firestore.rules`) al
 * público mientras el backend de Render opera con privilegios de servidor.
 */
'use strict';

const crypto = require('crypto');
const config = require('../config');
const metrics = require('./firestore-metrics');

let _serviceAccount = null;
let _parsedAttempted = false;
let _warnedNoSa = false;
let _cachedToken = null;
let _tokenExpiresAt = 0;
let _quotaBackoffUntilMs = 0;
// Sin límite, una conexión colgada retenía hasta 5 minutos la compra de ese cliente.
const REQUEST_TIMEOUT_MS = Number(process.env.FIRESTORE_TIMEOUT_MS) || 30_000;

function isFirestoreQuotaBackoffActive() {
  return Date.now() < _quotaBackoffUntilMs;
}

// Pausas progresivas tras 429 consecutivos: 5 → 15 → 60 min. Un éxito posterior reinicia la escalera.
const QUOTA_BACKOFF_STEPS_MS = [5 * 60 * 1000, 15 * 60 * 1000, 60 * 60 * 1000];
let _quotaBackoffLevel = 0;

function tripFirestoreQuotaBackoff(durationMs) {
  const now = Date.now();
  // Varias peticiones simultáneas con 429 cuentan como un solo evento.
  if (now < _quotaBackoffUntilMs && durationMs === undefined) return;
  const step = durationMs !== undefined
    ? durationMs
    : QUOTA_BACKOFF_STEPS_MS[Math.min(_quotaBackoffLevel, QUOTA_BACKOFF_STEPS_MS.length - 1)];
  if (durationMs === undefined) _quotaBackoffLevel += 1;
  const nextUntil = now + step;
  if (nextUntil > _quotaBackoffUntilMs) {
    _quotaBackoffUntilMs = nextUntil;
    console.warn(`[FirestoreClient] ⏸️ Cuota 429 detectada; pausando tareas en segundo plano por ${Math.round(step / 1000)}s (nivel ${_quotaBackoffLevel}).`);
  }
}

/** Pausas seguidas por cuota agotada. Desde 2, la base lleva más de 5 minutos sin responder; 0 = responde. */
function getFirestoreQuotaLevel() {
  return _quotaBackoffLevel;
}

function resetFirestoreQuotaBackoff() {
  _quotaBackoffUntilMs = 0;
  _quotaBackoffLevel = 0;
}

/** Tareas no esenciales se pausan con 429 vigente o al acercarse al límite diario gratuito. */
function isFirestoreBackgroundPaused() {
  return isFirestoreQuotaBackoffActive() || metrics.lowConsumptionMode();
}

function getServiceAccount() {
  if (_parsedAttempted) return _serviceAccount;
  _parsedAttempted = true;

  const raw = config.firebase.serviceAccount;
  if (!raw) return null;

  try {
    const jsonText = raw.trim().startsWith('{')
      ? raw
      : Buffer.from(raw, 'base64').toString('utf8');
    const parsed = JSON.parse(jsonText);
    if (parsed && parsed.client_email && parsed.private_key) {
      _serviceAccount = {
        ...parsed,
        private_key: String(parsed.private_key).replace(/\\n/g, '\n'),
      };
    }
  } catch (err) {
    console.error('[FirestoreClient] Error parseando FIREBASE_SERVICE_ACCOUNT:', err.message);
  }
  return _serviceAccount;
}

function getEmulatorHost() {
  return String(process.env.FIRESTORE_EMULATOR_HOST || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
}

function hasServiceAccount() {
  return !!getServiceAccount() || !!getEmulatorHost();
}

function base64Url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function getAccessToken() {
  const sa = getServiceAccount();
  if (!sa) {
    if (!_warnedNoSa) {
      _warnedNoSa = true;
      console.warn('[FirestoreClient] FIREBASE_SERVICE_ACCOUNT no configurada; peticiones Firestore irán sin Bearer token.');
    }
    return null;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (_cachedToken && nowSec < (_tokenExpiresAt - 300)) {
    return _cachedToken;
  }

  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64Url(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: nowSec,
    exp: nowSec + 3600,
  }));

  const signingInput = `${header}.${claim}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  const signature = base64Url(signer.sign(sa.private_key));
  const assertion = `${signingInput}.${signature}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${encodeURIComponent(assertion)}`,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`OAuth2 token error (${res.status}): ${errText.slice(0, 180)}`);
  }

  const data = await res.json();
  _cachedToken = data.access_token;
  _tokenExpiresAt = nowSec + (parseInt(data.expires_in, 10) || 3600);
  return _cachedToken;
}

function getProjectId() {
  return (getServiceAccount()?.project_id) || config.firebase.projectId || 'fichas-royota';
}

function getRootUrl() {
  const projectId = getProjectId();
  const emulatorHost = getEmulatorHost();
  if (emulatorHost) {
    return `http://${emulatorHost}/v1/projects/${projectId}/databases/(default)`;
  }
  return `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)`;
}

function getBaseUrl() {
  return `${getRootUrl()}/documents`;
}

function getDocumentResourceName(relPath) {
  const clean = String(relPath || '').replace(/^\/+/, '');
  return `projects/${getProjectId()}/databases/(default)/documents/${clean}`;
}

/**
 * Ejecuta una petición HTTP contra Firestore REST API.
 * `relPath` puede empezar con `/` (ej. `/telemetry/mikrotik`) o ser URL completa.
 */
async function firestoreFetch(relPath, options = {}) {
  const url = (relPath.startsWith('https://') || relPath.startsWith('http://'))
    ? relPath
    : (relPath.startsWith(':')
        ? `${getBaseUrl()}${relPath}`
        : `${getBaseUrl()}${relPath.startsWith('/') ? '' : '/'}${relPath}`);

  const headers = { ...(options.headers || {}) };
  if (getEmulatorHost()) {
    if (!headers.Authorization) {
      headers.Authorization = 'Bearer owner';
    }
  } else {
    try {
      const token = await getAccessToken();
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    } catch (err) {
      console.warn('[FirestoreClient] Falló obtención de token OAuth2:', err.message);
    }
  }

  const component = metrics.componentFromStack(new Error().stack);
  const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...options, headers });
  if (res.status === 429) {
    tripFirestoreQuotaBackoff();
  } else if (res.ok && _quotaBackoffLevel > 0 && Date.now() >= _quotaBackoffUntilMs) {
    _quotaBackoffLevel = 0;
  }
  try { await measureOperation(res, url, options, component); } catch (_) { /* la medición nunca debe romper la operación */ }
  return res;
}

function collectionFromUrl(url) {
  const m = String(url).match(/\/documents\/([^/?:]+)/);
  return m ? decodeURIComponent(m[1]) : '-';
}

async function measureOperation(res, url, options, component) {
  const method = String(options.method || 'GET').toUpperCase();
  const isCommit = /documents:commit/.test(url);
  const isQuery = /:runQuery|:runAggregationQuery/.test(url);
  if (isCommit) {
    let writes = 0, deletes = 0, collection = '-';
    try {
      const list = JSON.parse(options.body || '{}').writes || [];
      for (const w of list) {
        if (w.delete) { deletes += 1; collection = collectionFromUrl(w.delete); }
        else { writes += 1; collection = collectionFromUrl(w.update?.name || w.transform?.document || ''); }
      }
    } catch (_) { /* cuerpo no JSON */ }
    metrics.record({ component, collection, writes: res.ok ? writes : 0, deletes: res.ok ? deletes : 0, status: res.status });
    return;
  }
  if (method === 'GET' || isQuery) {
    let reads = 0;
    if (res.ok) {
      const text = await res.clone().text();
      reads = (text.match(/"createTime"/g) || []).length;
      if (isQuery && reads === 0) reads = 1; // una consulta vacía se factura como 1 lectura
    }
    let collection = collectionFromUrl(url);
    if (isQuery) { try { collection = JSON.parse(options.body).structuredQuery.from[0].collectionId || '-'; } catch (_) { /* sin colección */ } }
    metrics.record({ component, collection, reads, status: res.status });
    return;
  }
  if (method === 'DELETE') {
    metrics.record({ component, collection: collectionFromUrl(url), deletes: res.ok ? 1 : 0, status: res.status });
    return;
  }
  metrics.record({ component, collection: collectionFromUrl(url), writes: res.ok ? 1 : 0, status: res.status });
}

/**
 * Ejecuta un commit atómico (Firestore REST :commit) con múltiples writes y precondiciones.
 */
async function commitWrites(writes = []) {
  const res = await firestoreFetch(`${getRootUrl()}/documents:commit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ writes }),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (_) {
    data = { raw: text };
  }
  return { ok: res.ok, status: res.status, data };
}

/**
 * Convierte un objeto plano JS al formato `fields` de Firestore REST API.
 */
function toFirestoreFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === undefined) continue;
    if (v === null) {
      fields[k] = { nullValue: null };
    } else if (typeof v === 'boolean') {
      fields[k] = { booleanValue: v };
    } else if (typeof v === 'number') {
      fields[k] = Number.isInteger(v)
        ? { integerValue: String(v) }
        : { doubleValue: v };
    } else {
      fields[k] = { stringValue: String(v) };
    }
  }
  return fields;
}

/**
 * Extrae el valor JS nativo de un campo Firestore REST.
 */
function decodeFirestoreValue(val) {
  if (!val || typeof val !== 'object') return undefined;
  if ('stringValue' in val) return val.stringValue;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('nullValue' in val) return null;
  if ('timestampValue' in val) return val.timestampValue;
  return undefined;
}

module.exports = {
  hasServiceAccount,
  getAccessToken,
  getProjectId,
  getRootUrl,
  getBaseUrl,
  getDocumentResourceName,
  firestoreFetch,
  commitWrites,
  toFirestoreFields,
  decodeFirestoreValue,
  isFirestoreQuotaBackoffActive,
  isFirestoreBackgroundPaused,
  getFirestoreQuotaLevel,
  tripFirestoreQuotaBackoff,
  resetFirestoreQuotaBackoff,
};
