/**
 * src/routes/mikrotik.js
 * ─────────────────────────────────────────────────────────────
 * Estado, diagnóstico, IP Bindings, Cloud Sync ACK, sanitización
 * anti-inyección RouterOS y colector temporal de auditoría (Opción A).
 */
'use strict';

const { Router } = require('express');
const config     = require('../config');
const { authRequired, superadminRequired } = require('../middleware/auth');
const { randomBytes } = require('node:crypto');
const safeDiagnostic = require('../services/mikrotik-safe-diagnostic');
const { buildVerifiedCreate } = require('../services/mikrotik-verified-create');
const syncRecovery = require('../services/mikrotik-sync-recovery');
const tlsMigration = require('../services/mikrotik-tls-migration');
const tokenRotation = require('../services/mikrotik-token-rotation');
const {
  buildProfileOnLoginScript,
  buildSafeMidnightResetOnEvent,
  buildStartupMidnightRecoveryOnEvent,
  buildNtpAndTimezoneLines,
} = require('../services/mikrotik-reconnection');
const mikrotik   = require('../services/mikrotik-api');
const { getDb, getSettings, setSettings } = require('../database');
const { recordTelemetry, getLatestTelemetry, getTelemetrySnapshot } = require('../services/mikrotik-telemetry');
const hardening = require('../services/mikrotik-hardening');
const paymentAccess = require('../services/mikrotik-payment-access');
const etapa5 = require('../services/mikrotik-etapa5');
const canalb = require('../services/mikrotik-canalb');
const routerHealth = require('../services/mikrotik-router-health');
const { buildEquipmentRules } = require('../services/mikrotik-equipment-range');
const { buildBindingUpsert } = require('../services/mikrotik-binding-line');
const { timingSafeEqualStr } = require('../utils/helpers');
const { hasServiceAccount, isFirestoreQuotaBackoffActive } = require('../services/firestore-client');
const {
  getPlansLive,
  invalidatePlansCache,
  resolveEffectiveProfileName,
  enqueueMikrotikOp,
  getPendingMikrotikOps,
  ackMikrotikOps,
  ensurePoolsStocked,
  getDoc,
  createDoc,
  setDoc,
  deleteDoc,
  listCollection,
  runQuery,
  isVoucherExpiredSSOT,
} = require('../services/firestore-store');
const { createRebootResync, parseUptimeSec } = require('../services/mikrotik-reboot-resync');
const { createDiskRecovery, parseStep, DISTINCT_RULES } = require('../services/mikrotik-disk-recovery');
const { createFilterBackup, parseReport, parseRestored } = require('../services/mikrotik-filter-backup');
const { createLiteAccess } = require('../services/mikrotik-lite-access');
const { createPaymentBlock } = require('../services/mikrotik-payment-block');
const { buildShareGuard, parseShareGuard, notBrowsing, shareGuardEnabled } = require('../services/mikrotik-share-guard');
const { buildHourGuard, parseHourGuard, hourGuardEnabled } = require('../services/mikrotik-hour-guard');
const { buildInternetReport, parseInternetReport, internetUsage } = require('../services/internet-usage');

const router = Router();

// Recarga de fichas cuando el router se reinicia (la flash llena le hace perder lo no guardado).
const rebootResync = createRebootResync({
  getDoc, setDoc, runQuery,
  getPlansLive: () => getPlansLive({ db: getDb() }),
  isExpired: isVoucherExpiredSSOT,
  resolveProfile: resolveEffectiveProfileName,
  // Última lista de ip-binding que reportó el router (se vuelve a crear tras un reinicio).
  getRouterBindings: async () => {
    const d = await getDoc('/telemetry/mikrotik_bindings');
    if (!d || !d.items_json) return [];
    try { const items = JSON.parse(d.items_json); return Array.isArray(items) ? items : []; } catch (_) { return []; }
  },
  log: (m) => console.log(m),
});

// Disco lleno del router: libera espacio y quita las reglas repetidas que vuelven con la configuración vieja.
const diskRecovery = createDiskRecovery({ log: (m) => console.log(m) });

// Con el disco lleno, un apagón puede borrar las reglas del cortafuegos: hay una copia en la nube y se reponen solas.
const filterBackup = createFilterBackup({ getDoc, setDoc, log: (m) => console.log(m) });

// Comprar en línea desde el WiFi con el disco casi lleno: completa el filtro anterior, que el router ya tiene guardado.
const liteAccess = createLiteAccess({ log: (m) => console.log(m) });
const paymentBlock = createPaymentBlock({ log: (m) => console.log(m) });

let _profilesNeedSync = false;
let _hardeningAction = null; // 'apply' | 'confirm' | null
let _hardeningLastDispatchedMs = 0;
let _routerAlignArmed = false;
let _routerAlignLastDispatchedMs = 0;

function infraChangesAllowed() {
  return process.env.ENABLE_ROUTER_INFRA_CHANGES === 'true';
}

// Rastrea IDs ya entregados al router en espera de ACK (evita re-inyección repetida en ventanas de 5s)
const _inFlightSync = {
  vouchers: new Map(),
  bindings: new Map(),
  removals: new Map(),
  queue:    new Map(),
};

// Marca de tiempo SQLite ('YYYY-MM-DD HH:MM:SS', UTC) calculada con el reloj de Node, no con el de SQLite.
function sqlTs(ms) { return new Date(ms).toISOString().slice(0, 19).replace('T', ' '); }

function isInFlight(map, id) {
  const ts = map.get(id);
  return ts && (Date.now() - ts) < 15_000;
}

function markInFlight(map, id) {
  map.set(id, Date.now());
}

// Expresiones regulares estrictas anti-inyección RouterOS
const REGEX_CODE     = /^[A-Z0-9][A-Z0-9_-]{2,23}$/;
const REGEX_PROFILE  = /^[A-Za-z0-9 _.-]{1,32}$/;
const REGEX_DURATION = /^\d+[mhd]$/;
const REGEX_SPEED    = /^\d+[MkGmkg]\/\d+[MkGmkg]$/;
const REGEX_MAC      = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;
const REGEX_IPV4     = /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const REGEX_NUM_LIST = /^\d+(,\d+)*,?$/;

function normalizeMac(raw) {
  return String(raw || '').trim().toUpperCase().replace(/-/g, ':');
}

function sanitizeRouterOsStr(str, fallback = 'Royota Cloud', maxLen = 64) {
  const cleaned = String(str || '')
    .replace(/["$\\[\]{};\r\n\t\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
  return cleaned || fallback;
}

function verifySyncToken(req) {
  const expected = config.mikrotik.syncToken;
  const expectedNext = config.mikrotik.syncTokenNext;
  if (!expected && !expectedNext) {
    console.warn('[MikroTik-Sync] ⚠️ MIKROTIK_SYNC_TOKEN no configurado en variables de entorno.');
    return false;
  }
  const headerToken = String(req.headers['x-sync-token'] || '');
  const queryToken = String(req.query.token || '');
  const provided = headerToken || queryToken;
  const matchesCurrent = expected ? timingSafeEqualStr(provided, expected) : false;
  const matchesNext = expectedNext ? timingSafeEqualStr(provided, expectedNext) : false;
  if (!matchesCurrent && !matchesNext) {
    return false;
  }
  req._syncAuthViaHeader = Boolean(headerToken);
  req._matchedSyncToken = provided;
  return true;
}

// GET /api/mikrotik/test — Estado de conectividad (Admin autenticado)
router.get('/test', authRequired, async (req, res) => {
  const now = Date.now();
  const telem = await getLatestTelemetry();

  const lastSeenMs = telem.lastSeen ? new Date(telem.lastSeen).getTime() : 0;
  const ageMs = lastSeenMs ? Math.max(0, now - lastSeenMs) : Infinity;
  const isRouterAlive = ageMs < 90_000;

  if (isRouterAlive) {
    const cleanVer = String(telem.version || 'RouterOS v7').replace(/\s*\(Enlace Nube Activo\)\s*$/i, '');
    return res.json({
      ok: true,
      routerboard: true,
      version: `${cleanVer} (Enlace Nube Activo)`,
      uptime: telem.uptime || 'Activo',
      cpuLoad: telem.cpuLoad !== null && telem.cpuLoad !== undefined ? telem.cpuLoad : 2,
      freeMemory: telem.freeMemory || 524288000,
      totalMemory: telem.totalMemory || 1073741824,
      syncMode: 'Cloud Sync Autónomo 24/7 (ONT / MikroTik)',
      lastSeen: telem.lastSeen,
    });
  }

  if (config.mikrotik.cloudSyncOnly) {
    const offlineMins = Number.isFinite(ageMs) ? Math.floor(ageMs / 60_000) : null;
    const lastSeenInfo = telem.lastSeen
      ? `Último pulso Cloud Sync hace ${offlineMins} min (${telem.lastSeen})`
      : 'Sin pulso Cloud Sync registrado aún';
    return res.status(502).json({
      ok: false,
      cloudSyncOnly: true,
      lastSeen: telem.lastSeen || null,
      version: telem.version || null,
      uptime: telem.uptime || null,
      error: `Router sin conexión Cloud Sync (${lastSeenInfo}). Conexión directa no disponible detrás de CGNAT del ISP.`,
    });
  }

  const result = await mikrotik.testConnection();
  res.status(result.ok ? 200 : 502).json(result);
});

// GET /api/mikrotik/profiles — Listar perfiles Hotspot
router.get('/profiles', authRequired, async (req, res) => {
  if (config.mikrotik.cloudSyncOnly) {
    return res.status(502).json({ error: 'Consulta directa REST no disponible en modo Cloud Sync (CGNAT)' });
  }
  try {
    const profiles = await mikrotik.listProfiles();
    res.json(Array.isArray(profiles) ? profiles : []);
  } catch (err) {
    res.status(502).json({ error: `Error al consultar perfiles: ${err.message}` });
  }
});

// GET /api/mikrotik/users — Usuarios Hotspot en el router
router.get('/users', authRequired, async (req, res) => {
  if (config.mikrotik.cloudSyncOnly) {
    return res.status(502).json({ error: 'Consulta directa REST no disponible en modo Cloud Sync (CGNAT)' });
  }
  try {
    res.json(await mikrotik.listHotspotUsers());
  } catch (err) {
    res.status(502).json({ error: `Error al consultar usuarios: ${err.message}` });
  }
});

// GET /api/mikrotik/active — Sesiones activas (Admin autenticado)
router.get('/active', authRequired, async (req, res) => {
  if (config.mikrotik.cloudSyncOnly) {
    return res.status(502).json({ error: 'Consulta directa REST no disponible en modo Cloud Sync (CGNAT)' });
  }
  try {
    res.json(await mikrotik.listActiveUsers());
  } catch (err) {
    res.status(502).json({ error: `Error al consultar sesiones: ${err.message}` });
  }
});

// GET /api/mikrotik/sync-log?limit=100 — Log de sincronización (Admin autenticado)
router.get('/firestore-usage', authRequired, superadminRequired, (_req, res) => {
  res.json({ ...require('../services/firestore-metrics').snapshot(), usage: require('../services/firestore-usage').usageSummary() });
});

router.get('/sync-log', authRequired, (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
  const logs  = getDb().prepare(
    'SELECT * FROM sync_log ORDER BY created_at DESC LIMIT ?'
  ).all(limit);
  res.json(logs);
});

// GET /api/mikrotik/sync/setup-script — Comando Cloud Sync con TLS y token en cabecera X-Sync-Token (solo Superadmin)
router.get('/sync/setup-script', authRequired, superadminRequired, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const rawToken = config.mikrotik.syncTokenNext || config.mikrotik.syncToken || '';
  const tokenPlaceholder = (req.query.include_token === '1' && rawToken) ? rawToken : '<MIKROTIK_SYNC_TOKEN>';
  const apiUrl = process.env.RENDER_EXTERNAL_URL || 'https://royota-bot.onrender.com';
  const scriptCmd = `/system script add name="sync-cloud-vouchers" policy=read,write,test source=":global royotaSyncBusy; :if (\\$royotaSyncBusy != true) do={ :set royotaSyncBusy true; :do {\\r\\n :do { /file remove [find where name=\\"sync.tmp.rsc\\"] } on-error={};\\r\\n :local cpu [/system resource get cpu-load];\\r\\n :local up [/system resource get uptime];\\r\\n :local ver [/system resource get version];\\r\\n :local mem [/system resource get free-memory];\\r\\n /tool fetch url=\\"${apiUrl}/api/mikrotik/sync/vouchers.rsc?cpu=\\$cpu&uptime=\\$up&version=\\$ver&mem=\\$mem\\" http-header-field=\\"X-Sync-Token:${tokenPlaceholder}\\" dst-path=\\"sync.tmp.rsc\\" check-certificate=yes;\\r\\n :delay 500ms;\\r\\n :local f [/file find where name=\\"sync.tmp.rsc\\"];\\r\\n :if (\\$f != \\"\\") do={\\r\\n :local fSize [/file get \\$f size];\\r\\n :if (\\$fSize > 40) do={ :local head [:pick [/file get \\$f contents] 0 15]; :if (\\$head = \\"# ROYOTA-RSC-V1\\") do={ /import file-name=\\"sync.tmp.rsc\\"; }; };\\r\\n :do { /file remove \\$f } on-error={};\\r\\n };\\r\\n} on-error={ :do { /file remove [find where name=\\"sync.tmp.rsc\\"] } on-error={} }; :set royotaSyncBusy false }"\n\n/system scheduler add interval=5s name="cloud-sync-scheduler" on-event="sync-cloud-vouchers" start-time=startup`;
  res.json({ script: scriptCmd, tokenConfigured: Boolean(rawToken), tokenMasked: req.query.include_token !== '1' });
});

// Migración TLS por SYNC (sin Winbox). Desarmada por defecto; solo superadmin.
router.post('/sync/tls/arm', authRequired, superadminRequired, (_req, res) => {
  if (!tlsMigration.enabled()) return res.status(403).json({ error: 'ENABLE_TLS_MIGRATION != true' });
  if (['delivered', 'confirming'].includes(tlsMigration.status().state)) return res.status(409).json({ error: 'Ya hay una migración en curso' });
  setSettings(tlsMigration.arm());
  res.json({ ok: true, message: 'Migración TLS armada (una sola entrega).' });
});
router.get('/sync/tls/status', authRequired, superadminRequired, (_req, res) => res.json({ ok: true, ...tlsMigration.status() }));

// GET /api/mikrotik/sync/migration-preview — Vista previa de migración TLS + X-Sync-Token con recuperación exacta (sin aplicar)
router.get('/sync/migration-preview', authRequired, superadminRequired, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const rawToken = config.mikrotik.syncTokenNext || config.mikrotik.syncToken || '';
  const token = (req.query.include_token === '1' && rawToken) ? rawToken : 'TOKEN_PLACEHOLDER_123456';
  const apiUrl = process.env.RENDER_EXTERNAL_URL || 'https://royota-bot.onrender.com';
  const migrationId = randomBytes(8).toString('hex');
  const probeToken = randomBytes(8).toString('hex');
  if (req.query.arm === '1') {
    setSettings({
      sync_mig_id: migrationId,
      sync_mig_probe: probeToken,
      sync_mig_expires: String(Date.now() + 10 * 60 * 1000),
      sync_mig_proved: '0',
    });
  }
  const s = getSettings();
  try {
    const migrationRsc = syncRecovery.buildSafeSyncMigrationRsc({ apiUrl, token, migrationId, probeToken });
    const confirmRsc = syncRecovery.buildSyncRecoveryConfirmRsc(migrationId);
    res.json({
      ok: true,
      tokenMasked: req.query.include_token !== '1',
      migrationId: req.query.arm === '1' ? migrationId : (s.sync_mig_id || migrationId),
      executionProved: s.sync_mig_proved === '1',
      canConfirmWatchdog: s.sync_mig_proved === '1' && Number(s.sync_mig_expires || 0) > Date.now(),
      migrationRsc,
      confirmRsc,
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// POST /api/mikrotik/sync/confirm-migration — Solo permite confirmar si el router ejecutó la prueba de migración
router.post('/sync/confirm-migration', authRequired, superadminRequired, (req, res) => {
  const migrationId = String(req.body?.migration_id || '').trim();
  const s = getSettings();
  if (!migrationId || migrationId !== s.sync_mig_id) {
    return res.status(409).json({ error: 'Identificador de migración inválido o no coincide.' });
  }
  if (Number(s.sync_mig_expires || 0) <= Date.now()) {
    return res.status(410).json({ error: 'La ventana de confirmación de migración ha expirado.' });
  }
  if (s.sync_mig_proved !== '1') {
    return res.status(409).json({ error: 'El router aún no ha demostrado ejecución efectiva con el nuevo SYNC.' });
  }
  res.json({
    ok: true,
    migrationId,
    confirmRsc: syncRecovery.buildSyncRecoveryConfirmRsc(migrationId),
  });
});

// POST /api/mikrotik/profiles/sync — Autorización explícita para sincronizar perfiles Hotspot
router.post('/profiles/sync', authRequired, superadminRequired, (_req, res) => {
  if (!infraChangesAllowed()) {
    return res.status(403).json({ error: 'Cambios de infraestructura en router deshabilitados (ENABLE_ROUTER_INFRA_CHANGES != true).' });
  }
  _profilesNeedSync = true;
  res.json({ ok: true, message: 'Sincronización de perfiles armada explícitamente.' });
});

// POST /api/mikrotik/payment-access/arm — Autorización explícita para instalar filtro de acceso temporal de pago
router.post('/payment-access/arm', authRequired, superadminRequired, (_req, res) => {
  if (!paymentAccess.paymentAccessInstallEnabled()) {
    return res.status(403).json({ error: 'Instalación del acceso de pago deshabilitada (ENABLE_PAYMENT_ACCESS_INSTALL != true).' });
  }
  paymentAccess.armPaymentAccessInstall();
  res.json({ ok: true, message: 'Instalación de filtro de acceso de pago armada explícitamente.' });
});

// POST /api/mikrotik/payment-access/rollback — Reversión específica (solo objetos ROYOTA del acceso de pago)
// Etapa 5 (hotspot, perfiles, reloj, vencimientos, Walled Garden): armado y reversión explícitos, solo superadmin.
for (const [path, fn, msg] of [['/etapa5/arm', () => etapa5.armEtapa5(), 'Etapa 5 armada: se enviará en los próximos ciclos de SYNC.'], ['/etapa5/undo', () => etapa5.armEtapa5Undo(), 'Reversión de la Etapa 5 armada.']]) {
  router.post(path, authRequired, superadminRequired, (_req, res) => {
    if (!etapa5.etapa5Enabled()) return res.status(403).json({ error: 'ENABLE_ETAPA5_INSTALL != true' });
    fn();
    res.json({ ok: true, message: msg });
  });
}
router.get('/etapa5/status', authRequired, superadminRequired, (_req, res) => res.json({ ok: true, ...etapa5.etapa5Status() }));

// Canal B v2 (recuperación independiente de Render/Firebase): instalación remota por SYNC, sin Winbox. Desarmado por defecto.
// El secreto solo vive en memoria hasta que el router confirma; nunca se guarda en disco/Firestore ni se devuelve en respuestas.
router.post('/canal-b/arm', authRequired, superadminRequired, (req, res) => {
  if (!canalb.canalbEnabled()) return res.status(403).json({ error: 'ENABLE_CANALB_INSTALL != true' });
  const b = req.body || {};
  let tlsOk = false;
  try { const st = diagnosticState(); const rep = st.status === 'done' ? JSON.parse(st.report) : null; tlsOk = Boolean(rep) && rep.SYNC_TLS_INSEGURO === 0; } catch (_) { /* sin informe */ }
  if (!tlsOk && b.acepto_riesgo_tls !== true) {
    return res.status(409).json({ error: 'El SYNC del router aún no valida TLS (o no hay informe): el secreto viajaría sin certificado validado. Haga primero la migración TLS (Etapa 6) o confirme acepto_riesgo_tls=true.' });
  }
  try {
    const base = (process.env.RENDER_EXTERNAL_URL || 'https://royota-bot.onrender.com').replace(/\/+$/, '');
    canalb.armCanalB('install', { secret: b.secret, url: b.url, interval: b.interval, latido: b.latido, ackBase: `${base}/api/mikrotik/sync/ack` });
    res.json({ ok: true, message: 'Canal B armado (se instala DESHABILITADO en los próximos ciclos de SYNC).' });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
for (const [path, kind, msg] of [['/canal-b/enable', 'enable', 'Habilitación del Canal B armada.'], ['/canal-b/remove', 'remove', 'Retirada del Canal B armada.']]) {
  router.post(path, authRequired, superadminRequired, (_req, res) => {
    if (!canalb.canalbEnabled()) return res.status(403).json({ error: 'ENABLE_CANALB_INSTALL != true' });
    canalb.armCanalB(kind); res.json({ ok: true, message: msg });
  });
}
router.get('/canal-b/status', authRequired, superadminRequired, (_req, res) => res.json({ ok: true, ...canalb.canalbStatus() }));

// Rotación del token SYNC: armado explícito; las respuestas nunca incluyen tokens.
const rotationTokens = () => ({ current: config.mikrotik.syncToken, next: config.mikrotik.syncTokenNext });
router.post('/sync/token/arm', authRequired, superadminRequired, (_req, res) => {
  try { tokenRotation.arm(rotationTokens()); res.json({ ok: true }); } catch (e) { res.status(409).json({ error: e.message }); }
});
router.get('/sync/token/status', authRequired, superadminRequired, (_req, res) => res.json({ ok: true, ...tokenRotation.status(rotationTokens()) }));

// Estado de instalación (para el asistente local): interruptores, estados de cada módulo y último diagnóstico. Solo lectura.
router.get('/instalacion/estado', authRequired, superadminRequired, (_req, res) => {
  const st = diagnosticState();
  let rep = null; try { rep = st.status === 'done' ? JSON.parse(st.report) : null; } catch (_) { /* ignorar */ }
  res.json({
    ok: true,
    interruptores: {
      ENABLE_PAYMENT_ACCESS_INSTALL: paymentAccess.paymentAccessInstallEnabled(),
      ENABLE_ETAPA5_INSTALL: etapa5.etapa5Enabled(),
      ENABLE_CANALB_INSTALL: canalb.canalbEnabled(),
      ENABLE_TLS_MIGRATION: tlsMigration.enabled(),
    },
    pagoWifi: paymentAccess.paymentAccessStatus(),
    etapa5: etapa5.etapa5Status(),
    canalB: canalb.canalbStatus(),
    diagnostico: { id: st.id, estado: st.status, solicitado: st.requested || null, informe: rep },
  });
});

router.post('/payment-access/rollback', authRequired, superadminRequired, (_req, res) => {
  if (!paymentAccess.paymentAccessInstallEnabled()) {
    return res.status(403).json({ error: 'Instalación del acceso de pago deshabilitada (ENABLE_PAYMENT_ACCESS_INSTALL != true).' });
  }
  paymentAccess.armPaymentAccessRollback();
  res.json({ ok: true, message: 'Reversión del acceso de pago armada explícitamente.' });
});

// ── IP BINDINGS (Dispositivos Exentos: Smart TVs, Cámaras, etc.) ──
router.get('/bindings', authRequired, async (req, res) => {
  try {
    const db = getDb();
    let local = db.prepare('SELECT * FROM ip_bindings ORDER BY created_at DESC').all();
    if (local.length === 0 && hasServiceAccount()) {
      const remote = await listCollection('ip_bindings', 200).catch(() => []);
      const ins = db.prepare(`
        INSERT OR IGNORE INTO ip_bindings (mac_address, comment, type, address, server, is_active, mikrotik_synced, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const b of remote) {
        if (!b.mac_address) continue;
        ins.run(b.mac_address, b.comment || '', b.type || 'bypassed', b.address || '', b.server || 'all', b.is_active ? 1 : 0, b.mikrotik_synced ? 1 : 0, b.created_at || new Date().toISOString());
      }
      local = db.prepare('SELECT * FROM ip_bindings ORDER BY created_at DESC').all();
    }
    res.json(local);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/bindings', authRequired, async (req, res) => {
  const { mac_address, comment, type, address } = req.body;
  if (!mac_address) return res.status(400).json({ error: 'Dirección MAC es requerida' });

  const cleanMac = normalizeMac(mac_address);
  if (!REGEX_MAC.test(cleanMac)) {
    return res.status(400).json({ error: 'Formato de MAC inválido (AA:BB:CC:DD:EE:FF)' });
  }

  const cleanAddress = address ? String(address).trim() : '';
  if (cleanAddress && !REGEX_IPV4.test(cleanAddress)) {
    return res.status(400).json({ error: 'Dirección IPv4 inválida' });
  }

  const cleanComment = sanitizeRouterOsStr(comment, 'Dispositivo Exento', 80);
  const cleanType = ['bypassed', 'blocked', 'regular'].includes(type) ? type : 'bypassed';

  const db = getDb();
  try {
    db.prepare(`
      INSERT INTO ip_bindings (mac_address, comment, type, address, server, is_active, mikrotik_synced, created_at)
      VALUES (?, ?, ?, ?, 'all', 1, 0, datetime('now'))
      ON CONFLICT(mac_address) DO UPDATE SET
        comment = excluded.comment,
        type = excluded.type,
        address = excluded.address,
        is_active = 1,
        mikrotik_synced = 0
    `).run(cleanMac, cleanComment, cleanType, cleanAddress);

    if (!config.mikrotik.cloudSyncOnly) {
      try {
        await mikrotik.createIpBinding(cleanMac, cleanComment, cleanType, cleanAddress);
        db.prepare('UPDATE ip_bindings SET mikrotik_synced = 1 WHERE mac_address = ?').run(cleanMac);
      } catch (_) {}
    }

    if (hasServiceAccount()) {
      const syncedRow = db.prepare('SELECT mikrotik_synced FROM ip_bindings WHERE mac_address = ?').get(cleanMac);
      try {
        await setDoc(`/ip_bindings/${encodeURIComponent(cleanMac)}`, {
          mac_address: cleanMac,
          comment: cleanComment,
          type: cleanType,
          address: cleanAddress,
          server: 'all',
          is_active: 1,
          mikrotik_synced: Boolean(syncedRow?.mikrotik_synced),
          created_at: new Date().toISOString(),
        }, { merge: true });
      } catch (fsErr) {
        db.prepare('DELETE FROM ip_bindings WHERE mac_address = ?').run(cleanMac);
        return res.status(503).json({ error: 'No se pudo persistir el binding en Firestore' });
      }
    }

    res.json({ ok: true, mac: cleanMac, comment: cleanComment, type: cleanType, address: cleanAddress });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/bindings/:mac', authRequired, async (req, res) => {
  const cleanMac = normalizeMac(decodeURIComponent(req.params.mac || ''));
  if (!REGEX_MAC.test(cleanMac)) {
    return res.status(400).json({ error: 'Formato de MAC inválido' });
  }
  const db = getDb();
  try {
    const prevBinding = db.prepare('SELECT * FROM ip_bindings WHERE mac_address = ? COLLATE NOCASE').get(cleanMac);
    db.prepare('DELETE FROM ip_bindings WHERE mac_address = ? COLLATE NOCASE').run(cleanMac);
    db.prepare('INSERT INTO pending_removals (mac_address) VALUES (?)').run(cleanMac);
    if (hasServiceAccount()) {
      try {
        await Promise.all([
          deleteDoc(`/ip_bindings/${encodeURIComponent(cleanMac)}`),
          setDoc(`/pending_removals/${encodeURIComponent(cleanMac)}`, {
            mac_address: cleanMac,
            created_at: new Date().toISOString(),
          }, { merge: true }),
        ]);
      } catch (fsErr) {
        db.prepare('DELETE FROM pending_removals WHERE mac_address = ? COLLATE NOCASE').run(cleanMac);
        if (prevBinding) {
          db.prepare(`
            INSERT OR IGNORE INTO ip_bindings (mac_address, comment, type, address, server, is_active, mikrotik_synced, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `).run(prevBinding.mac_address, prevBinding.comment, prevBinding.type, prevBinding.address, prevBinding.server, prevBinding.is_active, prevBinding.mikrotik_synced, prevBinding.created_at);
        }
        return res.status(503).json({ error: 'No se pudo persistir la eliminación en Firestore' });
      }
    }
    if (!config.mikrotik.cloudSyncOnly) {
      try { await mikrotik.removeIpBinding(cleanMac); } catch (_) {}
    }
    res.json({ ok: true, removed: cleanMac });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/mikrotik/sync/push-binding — Encolar IP Binding (Admin autenticado)
router.post('/sync/push-binding', authRequired, async (req, res) => {
  const { mac_address, comment, type, address } = req.body;
  if (!mac_address) return res.status(400).json({ error: 'MAC requerida' });

  const cleanMac = normalizeMac(mac_address);
  if (!REGEX_MAC.test(cleanMac)) {
    return res.status(400).json({ error: 'MAC inválida' });
  }

  const cleanAddress = address ? String(address).trim() : '';
  if (cleanAddress && !REGEX_IPV4.test(cleanAddress)) {
    return res.status(400).json({ error: 'IPv4 inválida' });
  }

  const cleanComment = sanitizeRouterOsStr(comment, 'Dispositivo Exento', 80);
  const cleanType = ['bypassed', 'blocked', 'regular'].includes(type) ? type : 'bypassed';

  try {
    getDb().prepare(`
      INSERT INTO ip_bindings (mac_address, comment, type, address, server, is_active, mikrotik_synced, created_at)
      VALUES (?, ?, ?, ?, 'all', 1, 0, datetime('now'))
      ON CONFLICT(mac_address) DO UPDATE SET
        comment = excluded.comment,
        type = excluded.type,
        address = excluded.address,
        is_active = 1,
        mikrotik_synced = 0
    `).run(cleanMac, cleanComment, cleanType, cleanAddress);

    if (hasServiceAccount()) {
      await setDoc(`/ip_bindings/${encodeURIComponent(cleanMac)}`, {
        mac_address: cleanMac,
        comment: cleanComment,
        type: cleanType,
        address: cleanAddress,
        server: 'all',
        is_active: 1,
        mikrotik_synced: false,
        created_at: new Date().toISOString(),
      }, { merge: true });
    }

    await enqueueMikrotikOp({
      op_id: `BIND_${cleanMac.replace(/:/g, '')}`,
      action: 'set_binding',
      mac: cleanMac,
      address: cleanAddress,
      bind_type: cleanType,
      comment: cleanComment,
    });

    console.log(`[Cloud-Sync] 📺 IP Binding ${cleanMac} (${cleanComment}) encolado.`);
    res.json({ ok: true, mac: cleanMac });
  } catch (err) {
    console.error('[Cloud-Sync] Error en push-binding:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/mikrotik/sync/push-batch — Encolar lote generado (Admin autenticado)
router.post('/sync/push-batch', authRequired, async (req, res) => {
  const { vouchers, plan } = req.body;
  if (!Array.isArray(vouchers) || !vouchers.length) {
    return res.status(400).json({ error: 'Lista de fichas requerida' });
  }

  const rawProfile  = (plan && plan.name) ? sanitizeRouterOsStr(plan.name, '1 Hora Basico', 32) : '1 Hora Basico';
  const rawDuration = (plan && plan.duration) ? String(plan.duration).trim().toLowerCase() : '1h';
  const rawSpeed    = (plan && plan.speed_limit) ? String(plan.speed_limit).trim() : '5M/2M';

  const profileName = REGEX_PROFILE.test(rawProfile) ? rawProfile : '1 Hora Basico';
  const duration    = REGEX_DURATION.test(rawDuration) ? rawDuration : '1h';
  const speedLimit  = REGEX_SPEED.test(rawSpeed) ? rawSpeed : '5M/2M';
  const sharedUsers = Math.min(20, Math.max(1, parseInt(plan?.shared_users, 10) || 1));

  const db = getDb();
  let insertCount = 0;

  try {
    let planRow = db.prepare('SELECT id, duration, profile_name FROM plans WHERE name = ? COLLATE NOCASE').get(profileName);
    if (!planRow) {
      const prc = Math.max(0, parseFloat(plan?.price) || 2000);
      const info = db.prepare(`
        INSERT INTO plans (name, duration, speed_limit, price, shared_users, profile_name)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(profileName, duration, speedLimit, prc, sharedUsers, profileName);
      planRow = { id: info.lastInsertRowid, duration, profile_name: profileName };
    }
    const resolvedPlanId = planRow.id;

    const insertStmt = db.prepare(`
      INSERT OR IGNORE INTO vouchers (code, plan_id, status, mikrotik_synced, created_at)
      VALUES (?, ?, 'available', 0, datetime('now'))
    `);

    const validCodes = [];
    const transaction = db.transaction((codes) => {
      for (const code of codes) {
        const clean = String(code).trim().toUpperCase();
        if (REGEX_CODE.test(clean)) {
          insertStmt.run(clean, resolvedPlanId);
          validCodes.push(clean);
          insertCount++;
        }
      }
    });

    transaction(vouchers);
    for (const cleanCode of validCodes.slice(0, 120)) {
      await enqueueMikrotikOp({
        op_id: `CREATE_${cleanCode}`,
        action: 'create_user',
        code: cleanCode,
        profile_name: resolveEffectiveProfileName({ profile_name: plan?.profile_name || profileName, name: profileName, speed_limit: speedLimit }),
        speed_limit: speedLimit,
        duration,
        shared_users: sharedUsers,
        comment: 'Royota Cloud Lote',
        plan_name: profileName,
      }).catch(() => {});
    }

    invalidatePlansCache();
    _profilesNeedSync = true;
    console.log(`[Cloud-Sync] 💾 ${insertCount} fichas persistidas para sincronización.`);
  } catch (err) {
    console.error('[Cloud-Sync] Error persistiendo lote en SQLite:', err.message);
  }

  res.json({ ok: true, queued: insertCount });
});

// POST /api/mikrotik/sync/plan-sync — Registrar/actualizar plan para sincronización en router (Admin autenticado)
router.post('/sync/plan-sync', authRequired, async (req, res) => {
  const { name, duration, speed_limit, speed, price, shared_users, shared, is_active } = req.body;
  const cleanName = sanitizeRouterOsStr(name, '', 32);
  if (!cleanName || !REGEX_PROFILE.test(cleanName)) {
    return res.status(400).json({ error: 'Nombre de plan inválido' });
  }

  const dur = REGEX_DURATION.test(String(duration || '').trim().toLowerCase()) ? String(duration).trim().toLowerCase() : '1h';
  const spdRaw = String(speed_limit || speed || '5M/5M').trim();
  const spd = REGEX_SPEED.test(spdRaw) ? spdRaw : '5M/5M';
  const shr = Math.min(20, Math.max(1, parseInt(shared_users || shared, 10) || 1));
  const prc = Math.max(0, parseFloat(price) || 0);
  const activeFlag = (is_active === 0 || is_active === '0' || is_active === false) ? 0 : 1;

  const db = getDb();
  const existing = db.prepare('SELECT id FROM plans WHERE name = ? COLLATE NOCASE').get(cleanName);
  if (existing) {
    db.prepare(`
      UPDATE plans SET duration = ?, speed_limit = ?, price = ?, shared_users = ?, is_active = ?, profile_name = ?
      WHERE id = ?
    `).run(dur, spd, prc, shr, activeFlag, cleanName, existing.id);
  } else {
    db.prepare(`
      INSERT INTO plans (name, duration, speed_limit, price, shared_users, is_active, profile_name)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(cleanName, dur, spd, prc, shr, activeFlag, cleanName);
  }
  invalidatePlansCache();
  if (infraChangesAllowed()) _profilesNeedSync = true;
  ensurePoolsStocked({ force: true, db }).catch(() => {});
  res.json({ ok: true, plan: cleanName });
});

// Colector seguro: datos agregados numéricos, sin exportar scripts, IP, MAC, PIN ni logs.
const AUDIT_TTL = 120000;
function diagnosticState() {
  const s = getSettings();
  const requested = Number(s.safe_diag_requested || 0);
  let status = s.safe_diag_status || "idle";
  if (["pending", "dispatched"].includes(status) && Date.now() - requested > AUDIT_TTL) status = "timeout";
  return { id: s.safe_diag_id || "", requested, status, report: s.safe_diag_report || "" };
}

router.post("/audit-upload", (req, res) => {
  if (!verifySyncToken(req)) return res.status(403).json({ error: "No autorizado" });
  const state = diagnosticState();
  if (state.status !== "dispatched" || req.query.id !== state.id) {
    return res.status(409).json({ error: "Solicitud vencida o no válida" });
  }
  let report;
  try { report = safeDiagnostic.parseReport(req.body); }
  catch (_) { return res.status(400).json({ error: "Informe inválido; no se almacenó" }); }
  setSettings({ safe_diag_status: "done", safe_diag_report: JSON.stringify(report) });
  return res.json({ ok: true });
});

router.get("/audit-report", authRequired, superadminRequired, (req, res) => {
  const state = diagnosticState();
  const report = state.status === "done" ? JSON.parse(state.report) : null;
  res.json({ id: state.id, status: state.status, done: state.status === "done", report });
});

router.post("/audit-trigger", authRequired, superadminRequired, (req, res) => {
  const state = diagnosticState();
  if (["pending", "dispatched"].includes(state.status)) return res.json({ ok: true, id: state.id, status: state.status });
  const id = randomBytes(16).toString("hex");
  try {
    safeDiagnostic.buildReportScript(
      config.mikrotik.syncToken,
      id,
      process.env.RENDER_EXTERNAL_URL || "https://royota-bot.onrender.com"
    );
  } catch (_) {
    return res.status(503).json({ error: "Diagnóstico automático no disponible con la configuración actual" });
  }
  setSettings({ safe_diag_id: id, safe_diag_requested: String(Date.now()), safe_diag_status: "pending", safe_diag_report: "" });
  res.json({ ok: true, id, status: "pending" });
});

// POST /api/mikrotik/hardening-trigger — Desplegar hardening controlado (requiere superadmin + ENABLE_ROUTER_INFRA_CHANGES)
router.post('/hardening-trigger', authRequired, superadminRequired, async (req, res) => {
  if (!infraChangesAllowed()) {
    return res.status(403).json({ error: 'Cambios de infraestructura en router deshabilitados (ENABLE_ROUTER_INFRA_CHANGES != true).' });
  }
  _hardeningAction = 'apply';
  _hardeningLastDispatchedMs = 0;
  const state = await hardening.saveHardeningState('armed', 'Despliegue controlado armado; esperando próximo pulso Cloud Sync.');
  res.json({ ok: true, ...state });
});

// POST /api/mikrotik/hardening-confirm — Confirmar hardening validado (requiere superadmin + ENABLE_ROUTER_INFRA_CHANGES)
router.post('/hardening-confirm', authRequired, superadminRequired, async (req, res) => {
  if (!infraChangesAllowed()) {
    return res.status(403).json({ error: 'Cambios de infraestructura en router deshabilitados (ENABLE_ROUTER_INFRA_CHANGES != true).' });
  }
  _hardeningAction = 'confirm';
  _hardeningLastDispatchedMs = 0;
  const state = await hardening.saveHardeningState('confirm_armed', 'Confirmación armada para desactivar guardia auto-rollback.');
  res.json({ ok: true, ...state });
});

// POST /api/mikrotik/hardening-rollback — Deshabilitado permanentemente por seguridad
router.post('/hardening-rollback', authRequired, superadminRequired, (_req, res) => {
  return res.status(410).json({ error: 'El rollback antiguo está deshabilitado permanentemente porque altera firewall y permisos.' });
});

// GET /api/mikrotik/hardening-status — Consultar estado de hardening/auto-rollback
router.get('/hardening-status', authRequired, async (req, res) => {
  const state = await hardening.getHardeningState();
  res.json({ ok: true, pendingAction: _hardeningAction, ...state });
});

// GET /api/mikrotik/hardening-ack — Confirmación del router tras aplicar/confirmar/revertir hardening
router.get('/hardening-ack', async (req, res) => {
  if (!verifySyncToken(req)) {
    return res.status(403).send('# unauthorized\n');
  }
  const stage = String(req.query.stage || '').trim();
  if (!hardening.VALID_HARDENING_STAGES.has(stage)) {
    return res.status(400).send('# invalid stage\n');
  }
  await hardening.saveHardeningState(stage, `Router reportó stage=${stage} vía HTTPS.`);
  console.log(`[MikroTik-Hardening] ✅ ACK recibido del router: stage=${stage}`);
  res.setHeader('Content-Type', 'text/plain');
  res.send(`# hardening-ack ${stage}\n`);
});

// GET /api/mikrotik/sync/ack — Confirmación del router tras aplicar sync.rsc
const REGEX_OP_LIST   = /^[A-Za-z0-9_,-]{1,1800}$/;
const REGEX_CODE_LIST = /^[A-Za-z0-9_,-]{1,1800}$/;

function buildOneShotRouterAlignRsc(token) {
  const baseUrl = process.env.RENDER_EXTERNAL_URL || 'https://royota-bot.onrender.com';
  const wgHosts = [
    { host: 'royota.dctelematica.com', comment: 'Royota Portal' },
    { host: '*royota.dctelematica.com*', comment: 'Portal en Cloudflare' },
    { host: 'royota-bot.onrender.com', comment: 'Royota Backend Render' },
    { host: '*onrender.com*', comment: 'Render Cloud Sync' },
    { host: '*firestore.googleapis.com*', comment: 'Firebase Firestore' },
    { host: '*.googleapis.com', comment: 'Google APIs' },
    { host: '*.gstatic.com', comment: 'Google Static' },
    { host: '*.firebaseapp.com', comment: 'Firebase App' },
    { host: '*.firebaseio.com', comment: 'Firebase DB' },
    { host: 'wa.me', comment: 'WhatsApp Direct' },
    { host: 'api.whatsapp.com', comment: 'WhatsApp API' },
    { host: '*daviplata.com', comment: 'App Daviplata' },
    { host: '*nequi.com.co', comment: 'App Nequi' },
    { host: '*bancolombia.com', comment: 'App Bancolombia' },
    { host: '*davivienda.com', comment: 'App Davivienda' },
  ];

  const midnightEv = syncRecovery.escapeRouterOsString(buildSafeMidnightResetOnEvent());
  const startupEv = syncRecovery.escapeRouterOsString(buildStartupMidnightRecoveryOnEvent());
  const ntpLines = buildNtpAndTimezoneLines();
  const lines = [
    '# ROYOTA One-Shot Safe Router Alignment',
    ':do {',
    ...ntpLines.map((l) => `  ${l}`),
    '  /ip hotspot user profile',
    '  :if ([:len [find name="royota-pay"]] = 0) do={ add name="royota-pay" rate-limit="1M/1M" shared-users=1 keepalive-timeout=2m add-mac-cookie=no status-autorefresh=1m transparent-proxy=no } else={ set [find name="royota-pay"] rate-limit="1M/1M" shared-users=1 keepalive-timeout=2m add-mac-cookie=no }',
    '  :if ([:len [find name="perfil-trial-2m"]] = 0) do={ add name="perfil-trial-2m" rate-limit="1M/1M" shared-users=1 keepalive-timeout=2m add-mac-cookie=no status-autorefresh=1m transparent-proxy=no } else={ set [find name="perfil-trial-2m"] rate-limit="1M/1M" shared-users=1 keepalive-timeout=2m add-mac-cookie=no }',
    '  :do { /ip hotspot set [find name="hotspot1"] keepalive-timeout=2m addresses-per-mac=2 } on-error={}',
    '  :do { /ip hotspot profile set [find name="hsprof-royota"] login-by=cookie,http-chap,http-pap,mac-cookie http-cookie-lifetime=1d } on-error={}',

    `  :do { /system scheduler set [find name="reset-midnight-royota"] start-time=00:00:00 on-event="${midnightEv}" } on-error={}`,
    `  :if ([:len [/system scheduler find where name="royota-startup-cleanup"]] = 0) do={ /system scheduler add name="royota-startup-cleanup" interval=1m start-time=startup on-event="${startupEv}" disabled=no } else={ /system scheduler set [find where name="royota-startup-cleanup"] interval=1m start-time=startup on-event="${startupEv}" disabled=no }`,
    '  :do { /ip hotspot walled-garden remove [find comment="Servidor en la Nube Render"] } on-error={}',
    '  :do { /ip hotspot walled-garden remove [find comment="Backend Render"] } on-error={}',
    '  :do { /ip hotspot walled-garden remove [find comment="Portal Web Oficial"] } on-error={}',
    '  :do { /ip hotspot walled-garden remove [find comment="Firebase Cloud"] } on-error={}',
    '  :do { /ip hotspot walled-garden remove [find comment="Backend API Render"] } on-error={}',
    '  :do { /ip hotspot walled-garden remove [find comment="Portal Oficial Balneario Royota"] } on-error={}',
    '  :do { /ip hotspot walled-garden remove [find comment="Dominio Cloudflare"] } on-error={}',
    '  /ip hotspot walled-garden',
  ];

  for (const w of wgHosts) {
    lines.push(`  :if ([:len [find dst-host="${w.host}"]] = 0) do={ add dst-host="${w.host}" action=allow comment="${w.comment}" }`);
  }

  // Asegurar que las URLs de chequeo cautivo (Android/iOS/Windows) NO queden permitidas por *.gstatic.com/*.googleapis.com
  // para que si una sesión cae, el teléfono dispare auto-login por MAC cookie automáticamente al reconectar.
  lines.push('  :local wgProbes {"connectivitycheck.gstatic.com";"connectivitycheck.android.com";"clients3.google.com";"captive.apple.com";"www.msftconnecttest.com"}');
  lines.push('  :foreach ph in=$wgProbes do={ :do { remove [find dst-host=$ph] } on-error={} }');
  lines.push('  :local wgStatic [find dynamic=no disabled=no]');
  lines.push('  :local wgAnchor ""');
  lines.push('  :if ([:len $wgStatic] > 0) do={ :set wgAnchor ($wgStatic->0) }');
  lines.push('  :foreach ph in=$wgProbes do={');
  lines.push('    :if ($wgAnchor != "") do={');
  lines.push('      :do { add dst-host=$ph action=deny comment="Captive probe para auto-cookie y portal" place-before=$wgAnchor } on-error={}');
  lines.push('    } else={');
  lines.push('      :do { add dst-host=$ph action=deny comment="Captive probe para auto-cookie y portal" } on-error={}');
  lines.push('    }');
  lines.push('  }');

  lines.push(`  :do { /tool fetch url="${baseUrl}/api/mikrotik/sync/ack?align=1" http-header-field="X-Sync-Token:${token}" check-certificate=yes output=none } on-error={}`);
  lines.push('} on-error={}');
  return lines.join('\n') + '\n';
}

router.post('/sync/align-router', authRequired, superadminRequired, (req, res) => {
  if (!infraChangesAllowed()) {
    return res.status(403).json({ error: 'Cambios de infraestructura en router deshabilitados (ENABLE_ROUTER_INFRA_CHANGES != true).' });
  }
  _routerAlignArmed = true;
  _profilesNeedSync = true;
  return res.json({ ok: true, message: 'Alineación one-shot de MikroTik armada explícitamente para el próximo tick (<=5s).' });
});

router.get('/sync/ack', async (req, res) => {
  if (!verifySyncToken(req)) {
    return res.status(403).send('# unauthorized\n');
  }
  if (isFirestoreQuotaBackoffActive()) {
    // Sin cuota no se puede persistir la confirmación: el router reintentará con el mismo lote (idempotente).
    res.setHeader('Retry-After', '300');
    return res.status(503).send('# quota pause\n');
  }
  const db = getDb();
  try {
    db.prepare('DELETE FROM pending_sync_batches WHERE expires_at <= ?').run(sqlTs(Date.now() - 24 * 60 * 60 * 1000));
  } catch (_) {}

  const batchId = String(req.query.batch || '').trim();
  let batchRecord = null;
  if (batchId) {
    if (!/^[a-f0-9]{16}$/.test(batchId)) {
      return res.status(400).send('# invalid batch\n');
    }
    batchRecord = db.prepare('SELECT * FROM pending_sync_batches WHERE batch_id = ?').get(batchId);
    if (!batchRecord && hasServiceAccount()) {
      try { batchRecord = await getDoc(`/sync_batches/${batchId}`); } catch (_) {}
    }
    if (!batchRecord) {
      return res.status(409).send('# unknown batch\n');
    }
    // Confirmación tardía: un lote vencido sigue siendo prueba válida de lo que se entregó (ACK idempotente).
    // Solo se rechaza pasadas 24 h, cuando el lote ya no es confiable.
    if (batchRecord.expires_at) {
      const expStr = String(batchRecord.expires_at);
      const expIso = (expStr.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(expStr)) ? expStr : `${expStr.replace(' ', 'T')}Z`;
      const expMs = Date.parse(expIso);
      if (Number.isFinite(expMs) && expMs + 24 * 60 * 60 * 1000 <= Date.now()) {
        return res.status(410).send('# expired batch\n');
      }
    }
    if (batchRecord.acked_at) {
      res.setHeader('Content-Type', 'text/plain');
      return res.send('# ok\n');
    }
  }
  const allowVal = (allowedCsv, val) => !batchRecord || String(allowedCsv || '').split(',').filter(Boolean).includes(String(val));

  const vRaw  = String(req.query.v || '').trim();
  const bRaw  = String(req.query.b || '').trim();
  const rRaw  = String(req.query.r || '').trim();
  const qRaw  = String(req.query.q || '').trim();
  const vcRaw = String(req.query.vc || '').trim();
  const pcRaw = String(req.query.pc || '').trim();
  const apRaw = String(req.query.ap || '').trim();
  paymentAccess.acknowledgePaymentAccess(String(req.query.payment_access || ''), String(req.query.pf || ''));
  for (const x of [liteAccess, paymentBlock]) x.onAck(paymentAccess.ackStage(req.query.payment_access), paymentAccess.paymentAccessStatus().detail);
  if (req.query.etapa5) etapa5.acknowledgeEtapa5(String(req.query.etapa5));
  if (req.query.canalb) canalb.acknowledgeCanalB(String(req.query.canalb));
  if (req.query.tls) tlsMigration.acknowledge(String(req.query.tls));
  if (req.query.rot) tokenRotation.acknowledge(String(req.query.rot));
  if (req.query.canalb_order) canalb.acknowledgeOrder(String(req.query.canalb_order));
  if (req._syncAuthViaHeader && req.query.mig && req.query.probe) {
    const st = getSettings();
    if (req.query.mig === st.sync_mig_id && req.query.probe === st.sync_mig_probe && Number(st.sync_mig_expires || 0) > Date.now()) {
      setSettings({ sync_mig_proved: '1' });
    }
  }

  try {
    if (REGEX_NUM_LIST.test(vRaw)) {
      const ids = vRaw.split(',').map((n) => parseInt(n, 10)).filter((n) => n > 0 && allowVal(batchRecord?.voucher_ids, n));
      if (ids.length) {
        const batchVoucherMap = new Map(
          String(batchRecord?.voucher_id_codes || '')
            .split(',')
            .filter(Boolean)
            .map((pair) => {
              const idx = pair.indexOf(':');
              return idx > 0 ? [parseInt(pair.slice(0, idx), 10), pair.slice(idx + 1)] : [NaN, ''];
            })
        );
        const codesFromBatch = ids.map((id) => batchVoucherMap.get(id)).filter((c) => REGEX_CODE.test(c || ''));
        const targetCodes = codesFromBatch;

        // Firestore primero: si falla, SQLite sigue pendiente. exists:true evita recrear fichas borradas.
        if (hasServiceAccount() && targetCodes.length) {
          const fsRes = await Promise.allSettled(targetCodes.map((c) =>
            setDoc(`/vouchers/${encodeURIComponent(c)}`, { mikrotik_synced: true, synced_at: new Date().toISOString() }, { merge: true, exists: true })
          ));
          const failed = fsRes.filter((r) => r.status === 'rejected' && r.reason?.status !== 404);
          if (failed.length > 0) {
            throw new Error(`Fallo confirmando ${failed.length} vouchers en Firestore`);
          }
        }
        if (targetCodes.length) {
          const codePh = targetCodes.map(() => '?').join(',');
          db.prepare(`UPDATE vouchers SET mikrotik_synced = 1 WHERE code IN (${codePh})`).run(...targetCodes);
        }
        ids.forEach((id) => _inFlightSync.vouchers.delete(id));
      }
    }
    if (REGEX_NUM_LIST.test(bRaw)) {
      const ids = bRaw.split(',').map((n) => parseInt(n, 10)).filter((n) => n > 0 && allowVal(batchRecord?.binding_ids, n));
      if (ids.length) {
        const batchMacMap = new Map(
          String(batchRecord?.binding_macs || '')
            .split(',')
            .filter(Boolean)
            .map((pair) => {
              const idx = pair.indexOf(':');
              return idx > 0 ? [parseInt(pair.slice(0, idx), 10), pair.slice(idx + 1)] : [NaN, ''];
            })
        );
        const macsFromBatch = ids.map((id) => batchMacMap.get(id)).filter((m) => REGEX_MAC.test(m || ''));
        const targetMacs = macsFromBatch;

        if (hasServiceAccount() && targetMacs.length) {
          const fsRes = await Promise.allSettled(targetMacs.map((mac) =>
            setDoc(`/ip_bindings/${encodeURIComponent(mac)}`, { mikrotik_synced: true }, { merge: true })
          ));
          const failed = fsRes.filter((r) => r.status === 'rejected');
          if (failed.length > 0) {
            throw new Error(`Fallo confirmando ${failed.length} ip_bindings en Firestore`);
          }
        }
        if (targetMacs.length) {
          const macPh = targetMacs.map(() => '?').join(',');
          db.prepare(`UPDATE ip_bindings SET mikrotik_synced = 1 WHERE mac_address IN (${macPh})`).run(...targetMacs);
        }
        ids.forEach((id) => _inFlightSync.bindings.delete(id));
      }
    }
    if (REGEX_NUM_LIST.test(rRaw)) {
      const ids = rRaw.split(',').map((n) => parseInt(n, 10)).filter((n) => n > 0 && allowVal(batchRecord?.removal_ids, n));
      if (ids.length) {
        const batchRemMap = new Map(
          String(batchRecord?.removal_macs || '')
            .split(',')
            .filter(Boolean)
            .map((pair) => {
              const idx = pair.indexOf(':');
              return idx > 0 ? [parseInt(pair.slice(0, idx), 10), pair.slice(idx + 1)] : [NaN, ''];
            })
        );
        const macsFromBatch = ids.map((id) => batchRemMap.get(id)).filter((m) => REGEX_MAC.test(m || ''));
        const targetMacs = macsFromBatch;

        if (hasServiceAccount() && targetMacs.length) {
          const fsRes = await Promise.allSettled(targetMacs.map((mac) =>
            deleteDoc(`/pending_removals/${encodeURIComponent(mac)}`)
          ));
          const failed = fsRes.filter((r) => r.status === 'rejected');
          if (failed.length > 0) {
            throw new Error(`Fallo eliminando ${failed.length} pending_removals en Firestore`);
          }
        }
        if (targetMacs.length) {
          const macPh = targetMacs.map(() => '?').join(',');
          db.prepare(`DELETE FROM pending_removals WHERE mac_address IN (${macPh})`).run(...targetMacs);
        }
        ids.forEach((id) => _inFlightSync.removals.delete(id));
      }
    }

    const opIds = REGEX_OP_LIST.test(qRaw)
      ? qRaw.split(',').map((s) => s.trim()).filter((id) => id && allowVal(batchRecord?.queue_ids, id))
      : [];
    const voucherCodes = REGEX_CODE_LIST.test(vcRaw)
      ? vcRaw.split(',').map((s) => s.trim().toUpperCase()).filter((c) => REGEX_CODE.test(c) && allowVal(batchRecord?.voucher_codes, c))
      : [];
    const payPassCodes = REGEX_CODE_LIST.test(pcRaw)
      ? pcRaw.split(',').map((s) => s.trim().toUpperCase()).filter((c) => REGEX_CODE.test(c) && allowVal(batchRecord?.pay_pass_codes, c))
      : [];
    const activePayCodes = /^[A-Z0-9_-]{3,24}(~\d{1,6})?(,[A-Z0-9_-]{3,24}(~\d{1,6})?)*$/i.test(apRaw)
      ? apRaw.split(',').map((s) => {
          const [rawCode, rawUp] = s.trim().toUpperCase().split('~');
          return { code: rawCode, uptimeSec: Math.max(0, parseInt(rawUp || '0', 10) || 0) };
        }).filter((item) => REGEX_CODE.test(item.code))
      : [];

    if (opIds.length || voucherCodes.length || payPassCodes.length || activePayCodes.length) {
      opIds.forEach((id) => _inFlightSync.queue.delete(id));
      await ackMikrotikOps({ opIds, voucherCodes, payPassCodes, activePayCodes, db });
    }
    if (batchRecord && !batchRecord.acked_at) {
      const ackedIso = new Date().toISOString();
      if (hasServiceAccount()) {
        await setDoc(`/sync_batches/${batchId}`, { acked_at: ackedIso }, { merge: true });
      }
      db.prepare("UPDATE pending_sync_batches SET acked_at = datetime('now') WHERE batch_id = ?").run(batchId);
    }
    if (req.query.align === '1') {
      db.prepare(`
        INSERT INTO sync_log (action, voucher_code, status, response, duration_ms)
        VALUES ('align', 'ROUTER', 'success', 'Alineación Hotspot/DHCP/WalledGarden aplicada', 0)
      `).run();
      console.log('[Cloud-Sync ACK] ✅ Router alineado (align=1).');
    }
  } catch (err) {
    console.error('[Cloud-Sync ACK] Error:', err.message);
    res.setHeader('Content-Type', 'text/plain');
    return res.status(500).send('# ack error\n');
  }
  res.setHeader('Content-Type', 'text/plain');
  res.send('# ack ok\n');
});

// GET /api/mikrotik/sync/storage — Reporte de memoria del router (solo lectura en el router; 1 por minuto como máximo)
let _lastStorageReportAt = 0;
router.get('/sync/storage', async (req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  if (!verifySyncToken(req)) return res.status(403).send('# unauthorized\n');
  let report;
  try { report = routerHealth.parseStorageReport(req.query); } catch (_) { return res.status(400).send('# invalid\n'); }
  const now = Date.now();
  if (now - _lastStorageReportAt < 60_000) return res.send('# ok\n');
  _lastStorageReportAt = now;
  diskRecovery.observe(report, now);
  liteAccess.observe(report, now);
  const doc = { ...report, ...diskRecovery.summary(), ...filterBackup.summary(), reported_at: new Date(now).toISOString() };
  console.log('[RouterHealth] memoria:', JSON.stringify(doc));
  if (hasServiceAccount() && !isFirestoreQuotaBackoffActive()) {
    try { await setDoc('/telemetry/mikrotik_storage', doc, { merge: true }); } catch (e) { console.warn('[RouterHealth] Firestore:', e.message); }
  }
  return res.send('# ok\n');
});

let _touchedPending = false; // se tocaron bindings en un SYNC que no podía llevar las reglas de los equipos

// GET /api/mikrotik/sync/disk-step — Resultado de un paso de limpieza del disco (el siguiente sale en el próximo SYNC)
let _lastDiskStepSavedAt = 0;
router.get('/sync/disk-step', async (req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  if (!verifySyncToken(req)) return res.status(403).send('# unauthorized\n');
  let step;
  try { step = parseStep(req.query); } catch (_) { return res.status(400).send('# invalid\n'); }
  diskRecovery.onStep(step);
  if (step.n > DISTINCT_RULES) filterBackup.release();
  const now = Date.now();
  if (step.n > DISTINCT_RULES && now - _lastDiskStepSavedAt >= 60_000 && hasServiceAccount() && !isFirestoreQuotaBackoffActive()) {
    _lastDiskStepSavedAt = now;
    try { await setDoc('/telemetry/mikrotik_storage', { ...diskRecovery.summary(), v1_rules: step.n - Math.max(step.r, 0), free_hdd: step.f, disk_step_at: new Date(now).toISOString() }, { merge: true }); } catch (e) { console.warn('[Disco] Firestore:', e.message); }
  }
  return res.send('# ok\n');
});

// GET /api/mikrotik/sync/share-guard — El router informa si la regla «una ficha, un equipo» está activa y cuántos perfiles la respetan
let _lastShareGuard = { key: '', at: 0 };
// Si con la regla puesta los clientes no navegan, se apaga sola y queda guardado (auto_off) para que un reinicio del servidor no la reponga.
let _shareOff = null, _shareOffNow = false;
async function shareGuardRsc(apiBase, token) {
  if (_shareOff === null) {
    try { _shareOff = Boolean((await getDoc('/telemetry/mikrotik_share'))?.auto_off); } catch (_) { return ''; } // sin saberlo no se toca nada
  }
  _shareOffNow = false;
  return '\n' + buildShareGuard({ apiBase, token, enabled: shareGuardEnabled() && !_shareOff });
}
router.get('/sync/share-guard', async (req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  if (!verifySyncToken(req)) return res.status(403).send('# unauthorized\n');
  let report;
  try { report = parseShareGuard(req.query); } catch (_) { return res.status(400).send('# invalid\n'); }
  if (!_shareOff && notBrowsing(report)) {
    _shareOff = _shareOffNow = true;
    console.warn(`[Un equipo] ${report.silent_sessions} de ${report.long_sessions} clientes no navegan con la regla puesta: se retira sola.`);
  }
  const now = Date.now(), key = JSON.stringify(report);
  // Llega cada 10 min: se guarda si cambió o una vez por hora.
  if ((key !== _lastShareGuard.key || now - _lastShareGuard.at >= 3600_000) && hasServiceAccount() && !isFirestoreQuotaBackoffActive()) {
    try {
      await setDoc('/telemetry/mikrotik_share', { ...report, ...(_shareOff ? { auto_off: true } : {}), reported_at: new Date(now).toISOString() }, { merge: true });
      _lastShareGuard = { key, at: now };
    } catch (e) { console.warn('[Un equipo] Firestore:', e.message); }
  }
  return res.send('# ok\n');
});

// GET /api/mikrotik/sync/hour-guard — El router informa si los perfiles de 1 hora ya no tienen el script que cortaba las fichas antes de tiempo
let _lastHourGuard = { key: '', at: 0 };
router.get('/sync/hour-guard', async (req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  if (!verifySyncToken(req)) return res.status(403).send('# unauthorized\n');
  let report;
  try { report = parseHourGuard(req.query); } catch (_) { return res.status(400).send('# invalid\n'); }
  const now = Date.now(), at = new Date(now).toISOString(), key = JSON.stringify(report);
  // Llega cada 10 min: se guarda si cambió o una vez cada 6 horas.
  if ((key !== _lastHourGuard.key || now - _lastHourGuard.at >= 6 * 3600_000) && hasServiceAccount() && !isFirestoreQuotaBackoffActive()) {
    try {
      const corrected = report.fixed_now || report.timers_removed;
      await setDoc('/telemetry/mikrotik_hour', { ...report, ...(corrected ? { last_fix_at: at, last_fix_profiles: report.fixed_now, last_fix_timers: report.timers_removed } : {}), reported_at: at }, { merge: true });
      _lastHourGuard = { key, at: now };
    } catch (e) { console.warn('[1 hora] Firestore:', e.message); }
  }
  return res.send('# ok\n');
});

// GET /api/mikrotik/sync/internet — Contadores de la salida a internet, cada minuto (solo lectura en el router)
router.get('/sync/internet', (req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  if (!verifySyncToken(req)) return res.status(403).send('# unauthorized\n');
  let report;
  try { report = parseInternetReport(req.query, parseUptimeSec); } catch (_) { return res.status(400).send('# invalid\n'); }
  internetUsage().observe(report); // guarda aparte: el router no espera a la base de datos
  return res.send('# ok\n');
});

// GET /api/mikrotik/internet-usage?month=AAAA-MM — Consumo de internet por día, para el panel
router.get('/internet-usage', authRequired, superadminRequired, async (req, res) => {
  try { res.json(await internetUsage().month(String(req.query.month || ''))); } catch (e) { console.warn('[Internet] consulta:', e.message); res.status(503).json({ error: 'No se pudo consultar el consumo de internet' }); }
});

// POST /api/mikrotik/sync/filter-report — Reglas fijas del cortafuegos: copia diaria y comparación tras un arranque (solo lectura en el router)
router.post('/sync/filter-report', async (req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  if (!verifySyncToken(req)) return res.status(403).send('# unauthorized\n');
  let list = null;
  try { list = parseReport(typeof req.body === 'string' ? req.body : ''); } catch (e) { filterBackup.onInvalid(e.message); }
  if (hasServiceAccount() && !isFirestoreQuotaBackoffActive()) {
    try {
      if (list) await filterBackup.onReport(list);
      await setDoc('/telemetry/mikrotik_storage', filterBackup.summary(), { merge: true });
    } catch (e) { console.warn('[Reglas] Firestore:', e.message); }
  }
  return res.send('# ok\n');
});

// GET /api/mikrotik/sync/filter-restored — Resultado de reponer las reglas que borró un apagón (la comparación siguiente guarda el resumen)
router.get('/sync/filter-restored', (req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  if (!verifySyncToken(req)) return res.status(403).send('# unauthorized\n');
  try { filterBackup.onRestored(parseRestored(req.query)); } catch (_) { return res.status(400).send('# invalid\n'); }
  return res.send('# ok\n');
});

// POST /api/mikrotik/sync/bindings-report — Lista real de ip-binding del router (para el panel; 1 cada 10 s como máximo)
let _lastBindingsReportAt = 0;
router.post('/sync/bindings-report', async (req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  if (!verifySyncToken(req)) return res.status(403).send('# unauthorized\n');
  let items;
  try { items = routerHealth.parseBindingsReport(typeof req.body === 'string' ? req.body : ''); } catch (_) { return res.status(400).send('# invalid\n'); }
  const now = Date.now();
  if (now - _lastBindingsReportAt < 10_000) return res.send('# ok\n');
  _lastBindingsReportAt = now;
  if (hasServiceAccount() && !isFirestoreQuotaBackoffActive()) {
    // Sin merge: la lista reemplaza a la anterior (un binding borrado en el router desaparece del panel).
    // setDoc guarda listas como texto JSON: el panel lee items_json.
    try { await setDoc('/telemetry/mikrotik_bindings', { items_json: JSON.stringify(items), count: items.length, reported_at: new Date(now).toISOString() }); } catch (e) { console.warn('[RouterHealth] Firestore bindings:', e.message); }
  }
  return res.send('# ok\n');
});

// POST /api/mikrotik/sync/devices-report — Estado de conexión de los equipos autorizados (solo lectura; 1 cada 10 s como máximo)
let _lastDevicesReportAt = 0;
router.post('/sync/devices-report', async (req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  if (!verifySyncToken(req)) return res.status(403).send('# unauthorized\n');
  let rep;
  try { rep = routerHealth.parseDevicesReport(typeof req.body === 'string' ? req.body : ''); } catch (_) { return res.status(400).send('# invalid\n'); }
  const now = Date.now();
  if (now - _lastDevicesReportAt < 10_000) return res.send('# ok\n');
  _lastDevicesReportAt = now;
  if (hasServiceAccount() && !isFirestoreQuotaBackoffActive()) {
    // setDoc guarda listas como texto JSON: el panel lee items_json y near_json.
    try {
      await setDoc('/telemetry/mikrotik_devices', { items_json: JSON.stringify(rep.items), near_json: JSON.stringify(rep.near), net_json: JSON.stringify(rep.net), count: rep.items.length, reported_at: new Date(now).toISOString() });
    } catch (e) { console.warn('[RouterHealth] Firestore dispositivos:', e.message); }
  }
  return res.send('# ok\n');
});

// POST /api/mikrotik/sync/disk-report — Qué ocupa el disco del router (solo lectura; 1 cada 60 s como máximo)
let _lastDiskReportAt = 0;
router.post('/sync/disk-report', async (req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  if (!verifySyncToken(req)) return res.status(403).send('# unauthorized\n');
  let rep;
  try { rep = routerHealth.parseDiskReport(typeof req.body === 'string' ? req.body : ''); } catch (_) { return res.status(400).send('# invalid\n'); }
  const now = Date.now();
  if (now - _lastDiskReportAt < 60_000) return res.send('# ok\n');
  _lastDiskReportAt = now;
  if (hasServiceAccount() && !isFirestoreQuotaBackoffActive()) {
    try {
      await setDoc('/telemetry/mikrotik_disk', { files_json: JSON.stringify(rep.files), packages_json: JSON.stringify(rep.packages), info_json: JSON.stringify(rep.info), log_json: JSON.stringify(rep.log), reported_at: new Date(now).toISOString() });
    } catch (e) { console.warn('[RouterHealth] Firestore disco:', e.message); }
  }
  return res.send('# ok\n');
});

// GET /api/mikrotik/sync/vouchers.rsc — Descargado autónomamente por el MikroTik (Token requerido)
router.get('/sync/vouchers.rsc', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!verifySyncToken(req)) {
    return res.status(403).send('# Error: Acceso no autorizado a la cola de aprovisionamiento\n');
  }

  const version = req.query.version || req.query.v;
  const uptime  = req.query.uptime  || req.query.u;
  const cpu     = req.query.cpu     || req.query.c;
  const mem     = req.query.mem     || req.query.m;

  const prev = getTelemetrySnapshot();
  const prevStreak = Number(prev.headerSyncStreak || 0);
  recordTelemetry({
    lastSeen: new Date().toISOString(),
    authViaHeader: Boolean(req._syncAuthViaHeader),
    headerSyncStreak: req._syncAuthViaHeader ? prevStreak + 1 : 0,
    version: version ? `RouterOS ${sanitizeRouterOsStr(version, 'v7', 24)}` : (prev.version || 'RouterOS v7.25.1'),
    uptime: uptime ? sanitizeRouterOsStr(uptime, 'Activo', 32) : (prev.uptime || 'Activo'),
    cpuLoad: cpu !== undefined ? (parseInt(cpu, 10) || 0) : (prev.cpuLoad || 3),
    freeMemory: mem !== undefined ? (parseInt(mem, 10) || 0) : (prev.freeMemory || 524288000),
    totalMemory: 1073741824,
    ip: req.headers['x-forwarded-for'] || req.socket.remoteAddress,
  });

  const db = getDb();
  let rscCommands = '';
  const activeSyncToken = req._matchedSyncToken || config.mikrotik.syncToken;
  let resyncRsc = '';
  let rebooted = false;
  if (hasServiceAccount() && !isFirestoreQuotaBackoffActive()) {
    try {
      rebooted = await rebootResync.observe(uptime);
      if (rebooted) { routerHealth.forceStorageReport(); diskRecovery.onReboot(); filterBackup.onReboot(); }
      await filterBackup.load();
      // Recién arrancado, la recarga espera el resultado de la revisión del disco y de las reglas (máximo 2 min).
      if (!diskRecovery.holdReload() && !filterBackup.busy()) resyncRsc = await rebootResync.nextChunk();
    } catch (eR) { console.error('[Recarga] error:', eR.message); }
  }
  let diskRsc = '';
  try { diskRsc = diskRecovery.nextRsc({ apiBase: process.env.RENDER_EXTERNAL_URL || 'https://royota-bot.onrender.com', token: activeSyncToken }); } catch (eD) { console.error('[Disco] no se pudo preparar:', eD.message); }
  if (diskRecovery.takeDone()) routerHealth.forceAfterCleanup(); // reglas de los equipos y reportes, enseguida
  let migProbeRsc = '';
  if (req._syncAuthViaHeader && req.query.mig && req.query.probe) {
    const st = getSettings();
    if (req.query.mig === st.sync_mig_id && req.query.probe === st.sync_mig_probe && Number(st.sync_mig_expires || 0) > Date.now() && st.sync_mig_proved !== '1') {
      const baseUrl = process.env.RENDER_EXTERNAL_URL || 'https://royota-bot.onrender.com';
      migProbeRsc = `:do { :local royMigOk false; :local idn [/system identity get name]; :if ([:len $idn] >= 0) do={ :set royMigOk true }; :if ($royMigOk) do={ /tool fetch url="${baseUrl}/api/mikrotik/sync/ack?mig=${st.sync_mig_id}&probe=${st.sync_mig_probe}" http-header-field="X-Sync-Token:${activeSyncToken}" check-certificate=yes output=none } } on-error={}\n`;
    }
  }
  const checkoutAckUrl = (process.env.RENDER_EXTERNAL_URL || 'https://royota-bot.onrender.com') + '/api/mikrotik/sync/ack';
  try { rscCommands += canalb.canalbDispatch(checkoutAckUrl, activeSyncToken); } catch (eCb) { console.error('[CanalB] no se pudo preparar:', eCb.message); }
  if (etapa5.etapa5UndoDue()) {
    rscCommands += etapa5.buildEtapa5Undo(checkoutAckUrl, activeSyncToken) + '\n';
  } else if (etapa5.etapa5ApplyDue()) {
    try {
      const plans5 = await getPlansLive({ db });
      rscCommands += etapa5.buildEtapa5Apply(checkoutAckUrl, activeSyncToken, plans5.map((p) => ({ name: resolveEffectiveProfileName(p), duration: p.duration || '1h' }))) + '\n';
    } catch (e5) { console.error('[Etapa5] no se pudo preparar:', e5.message); }
  }
  if (paymentAccess.paymentAccessRollbackDue()) {
    rscCommands += paymentAccess.buildPaymentAccessRollback(checkoutAckUrl, activeSyncToken) + '\n';
  } else if (paymentAccess.paymentAccessInstallDue()) {
    rscCommands += paymentAccess.buildPaymentAccessInstall(checkoutAckUrl, activeSyncToken) + '\n';
  } else if (process.env.ENABLE_PAYMENT_ACCESS_PROBE === 'true') {
    if (paymentAccess.paymentAccessProbeDue()) {
      const ctx = { uptimeSec: parseUptimeSec(uptime), calm: !diskRsc && !resyncRsc && !diskRecovery.busy() && !filterBackup.busy() };
      const armar = liteAccess.due(ctx) ? paymentAccess.buildLiteInstall : paymentBlock.due(ctx) ? paymentAccess.buildBlockInstall : paymentAccess.buildPaymentAccessProbe;
      rscCommands += armar(checkoutAckUrl, activeSyncToken) + '\n';
    }
    rscCommands += paymentAccess.buildCheckoutCleanup(checkoutAckUrl, activeSyncToken) + '\n';
  }

  // 1. Despliegue/confirmación/rollback one-shot de hardening controlado (prioritario, 1 disparo)
  let dispatchedHardening = false;
  try {
    if (infraChangesAllowed() && _hardeningAction && (Date.now() - _hardeningLastDispatchedMs) > 15_000) {
      const action = _hardeningAction;
      _hardeningAction = null;
      _hardeningLastDispatchedMs = Date.now();
      dispatchedHardening = true;
      if (action === 'apply') {
        rscCommands += hardening.buildOneShotHardeningRsc(config.mikrotik.syncToken) + '\n';
        hardening.saveHardeningState('dispatched', 'Script de hardening con guardia 3-min enviado al router.').catch(() => {});
      } else if (action === 'confirm') {
        rscCommands += hardening.buildOneShotHardeningConfirmRsc(config.mikrotik.syncToken) + '\n';
      }
      console.log(`[MikroTik-Hardening] 📡 Script one-shot (${action}) enviado al router.`);
    }
  } catch (err) {
    console.warn('[MikroTik-Hardening] Aviso preparando script:', err.message);
  }

  // 2. Alineación one-shot o Colector de auditoría Opción A
  let dispatchedControl = dispatchedHardening;
  try {
    if (infraChangesAllowed() && !dispatchedControl && _routerAlignArmed && (Date.now() - _routerAlignLastDispatchedMs) > 15_000) {
      _routerAlignArmed = false;
      _routerAlignLastDispatchedMs = Date.now();
      dispatchedControl = true;
      rscCommands += buildOneShotRouterAlignRsc(config.mikrotik.syncToken) + '\n';
      console.log('[MikroTik-Align] 📡 Script seguro de alineación enviado al router.');
    }
  } catch (err) {
    console.warn('[MikroTik-Align] Aviso preparando alineación:', err.message);
  }

  let diagnosticRsc = '';
  try {
    const audit = diagnosticState();
    if (!dispatchedControl && audit.status === 'pending') {
      const rsc = safeDiagnostic.buildReportScript(
        config.mikrotik.syncToken,
        audit.id,
        process.env.RENDER_EXTERNAL_URL || 'https://royota-bot.onrender.com'
      );
      setSettings({ safe_diag_status: 'dispatched' });
      // Ejecutar diagnóstico al final, para no impedir las operaciones comerciales si falla HTTPS.
      diagnosticRsc = '\n' + rsc;
    }
  } catch (err) {
    console.warn('[MikroTik-Audit] Aviso preparando diagnóstico seguro:', err.message);
  }

  // 3. Sincronizar perfiles Hotspot SIN parámetro comment= (RouterOS v7 prohíbe comment en profile)
  if (infraChangesAllowed() && _profilesNeedSync) {
    try {
      const activePlans = await getPlansLive({ db });
      const seenProfiles = new Set();
      rscCommands += '/ip hotspot user profile\n';
      rscCommands += ':if ([:len [find name="royota-pay"]] = 0) do={ add name="royota-pay" rate-limit="1M/1M" shared-users=1 keepalive-timeout=2m add-mac-cookie=no status-autorefresh=1m transparent-proxy=no } else={ set [find name="royota-pay"] rate-limit="1M/1M" shared-users=1 keepalive-timeout=2m add-mac-cookie=no }\n';
      seenProfiles.add('royota-pay');
      rscCommands += ':if ([:len [find name="perfil-trial-2m"]] = 0) do={ add name="perfil-trial-2m" rate-limit="1M/1M" shared-users=1 keepalive-timeout=2m add-mac-cookie=no status-autorefresh=1m transparent-proxy=no } else={ set [find name="perfil-trial-2m"] rate-limit="1M/1M" shared-users=1 keepalive-timeout=2m add-mac-cookie=no }\n';
      seenProfiles.add('perfil-trial-2m');

      for (const p of activePlans) {
        const effName = resolveEffectiveProfileName(p);
        const speed = String(p.speed_limit || '5M/5M').trim();
        if (!effName || seenProfiles.has(effName) || !REGEX_PROFILE.test(effName) || !REGEX_SPEED.test(speed)) continue;
        seenProfiles.add(effName);
        const shared = 1;
        const onLoginEsc = syncRecovery.escapeRouterOsString(buildProfileOnLoginScript(p.duration || '1h'));
        rscCommands += `:if ([:len [find name="${effName}"]] = 0) do={ add name="${effName}" rate-limit="${speed}" shared-users=${shared} idle-timeout=none keepalive-timeout=2m status-autorefresh=1m add-mac-cookie=yes mac-cookie-timeout=1d transparent-proxy=no on-login="${onLoginEsc}" } else={ set [find name="${effName}"] rate-limit="${speed}" shared-users=${shared} idle-timeout=none keepalive-timeout=2m status-autorefresh=1m add-mac-cookie=yes mac-cookie-timeout=1d transparent-proxy=no on-login="${onLoginEsc}" }\n`;
      }
      _profilesNeedSync = false;
    } catch (pErr) {
      console.error('[Cloud-Sync] Error generando perfiles RSC:', pErr.message);
    }
  }

  const ackVouchers  = [];
  const ackBindings  = [];
  const ackRemovals  = [];
  const ackQueueIds  = [];
  const ackVoucherCodes = [];
  const ackPayCodes     = [];
  const handledCodes    = new Set();
  const handledMacs     = new Set();

  // 4. Cola persistente SSOT en Firestore (/mikrotik_queue: WSP- pool, PAYPOOL, lotes, revocaciones)
  try {
    const ops = await getPendingMikrotikOps({ db, exclude: (op) => isInFlight(_inFlightSync.queue, op.op_id) });
    const userAddLines = [];
    const userRemoveLines = [];
    const bindingLines = [];
    const payHandoffLines = [];

    for (const op of ops) {
      if (op.action === 'create_user' || op.action === 'create_pay_pass') {
        const clean = String(op.code || '').trim().toUpperCase();
        if (!REGEX_CODE.test(clean)) continue;
        const profRaw = String(op.profile_name || '').trim();
        const prof = op.action === 'create_pay_pass'
          ? 'royota-pay'
          : (REGEX_PROFILE.test(profRaw) ? profRaw : 'default');
        const dur = (op.duration && REGEX_DURATION.test(op.duration)) ? op.duration : (op.action === 'create_pay_pass' ? '3m' : '1h');
        const comm = sanitizeRouterOsStr(op.comment, op.action === 'create_pay_pass' ? `PAYPOOL ${clean}` : 'Royota Cloud', 48);
        if (prof === 'default' || !/^[1-9]\d{0,5}[mhd]$/.test(dur)) continue;
        const vcBit = op.action === 'create_pay_pass' ? `:set royAckPC ($royAckPC . "${clean},")` : `:set royAckVC ($royAckVC . "${clean},")`;
        userAddLines.push(`:do { ${buildVerifiedCreate({ code: clean, profile: prof, duration: dur, comment: comm })}; :set royAckQ ($royAckQ . "${op.op_id},"); ${vcBit} } on-error={}`);
        ackQueueIds.push(op.op_id);
        if (op.action === 'create_pay_pass') ackPayCodes.push(clean);
        else ackVoucherCodes.push(clean);
        handledCodes.add(clean);
        markInFlight(_inFlightSync.queue, op.op_id);
      } else if (op.action === 'prepare_checkout_user') {
        if (Date.parse(op.expires_at) <= Date.now()) {
          ackQueueIds.push(op.op_id);
          continue;
        }
        if (!paymentAccess.paymentAccessStatus().ready) continue;
        const checkoutScript = paymentAccess.buildCheckoutUser(op, checkoutAckUrl, activeSyncToken);
        if (checkoutScript) {
          payHandoffLines.push(checkoutScript);
          markInFlight(_inFlightSync.queue, op.op_id);
        }
      } else if (op.action === 'end_pay_pass') {
        const passCode = String(op.code || '');
        const paidCode = String(op.paid_code || '');
        const mac = normalizeMac(op.mac);
        const isCheckout = paymentAccess.CHECKOUT_CODE.test(passCode);
        if ((!isCheckout && !/^P[A-Z0-9]{5}$/.test(passCode)) || op.op_id !== `END_PAY_${passCode}` ||
            (paidCode ? !REGEX_CODE.test(paidCode) : !isCheckout) || paidCode === passCode || !REGEX_MAC.test(mac)) continue;
        const canEnd = paidCode ? `[:len [/ip hotspot user find name="${paidCode}"]] > 0` : 'true';
        const removeCheckoutUser = isCheckout
          ? `:foreach checkoutId in=[/ip hotspot user find where name="${passCode}" and profile="${paymentAccess.CHECKOUT_PROFILE}" and mac-address="${mac}"] do={ /ip hotspot user remove $checkoutId }; `
          : '';
        payHandoffLines.push(
          `:if (${canEnd}) do={ :do { ` +
          `:local tempActive [/ip hotspot active find user="${passCode}" mac-address="${mac}"]; ` +
          ':if ([:len $tempActive] > 0) do={ /ip hotspot active remove $tempActive }; ' +
          `:local tempCookies [/ip hotspot cookie find user="${passCode}" mac-address="${mac}"]; ` +
          ':if ([:len $tempCookies] > 0) do={ /ip hotspot cookie remove $tempCookies }; ' +
          removeCheckoutUser +
          `:set payHandoffAcks ($payHandoffAcks . "${op.op_id},") } on-error={} }`
        );
        markInFlight(_inFlightSync.queue, op.op_id);
      } else if (op.action === 'remove_user') {
        const clean = String(op.code || '').trim().toUpperCase();
        if (!REGEX_CODE.test(clean)) continue;
        userRemoveLines.push(`:do { /ip hotspot active remove [find user="${clean}"] } on-error={}`);
        userRemoveLines.push(`:do { /ip hotspot cookie remove [find user="${clean}"] } on-error={}`);
        userRemoveLines.push(`:do { /system scheduler remove [find where name="exp-${clean}"] } on-error={}`);
        userRemoveLines.push(`:do { /ip hotspot user remove [find name="${clean}"]; :if ([:len [/ip hotspot user find where name="${clean}"]] = 0) do={ :set royAckQ ($royAckQ . "${op.op_id},") } } on-error={}`);
        ackQueueIds.push(op.op_id);
        markInFlight(_inFlightSync.queue, op.op_id);
      } else if (op.action === 'set_binding') {
        const cleanMac = normalizeMac(op.mac);
        if (!REGEX_MAC.test(cleanMac)) continue;
        const cleanType = ['bypassed', 'blocked', 'regular'].includes(op.bind_type) ? op.bind_type : 'bypassed';
        const cleanAddr = (op.address && REGEX_IPV4.test(String(op.address).trim())) ? String(op.address).trim() : '';
        const commClean = sanitizeRouterOsStr(op.comment, 'Dispositivo Exento', 64);
        // Solo la entrada exacta (MAC + IP, o MAC sin IP): otra entrada de la misma MAC no bloquea el ACK.
        let upsertLine;
        try { upsertLine = buildBindingUpsert({ mac: cleanMac, type: cleanType, address: cleanAddr, comment: commClean, ackVar: 'royAckQ', ackId: op.op_id }); } catch (_) { continue; }
        bindingLines.push(upsertLine);
        ackQueueIds.push(op.op_id);
        handledMacs.add(cleanMac);
        markInFlight(_inFlightSync.queue, op.op_id);
      }
    }

    if (userAddLines.length) rscCommands += '\n/ip hotspot user\n' + userAddLines.join('\n') + '\n';
    if (userRemoveLines.length) rscCommands += '\n' + userRemoveLines.join('\n') + '\n';
    if (bindingLines.length) rscCommands += '\n/ip hotspot ip-binding\n' + bindingLines.join('\n') + '\n';
    if (payHandoffLines.length) {
      const ackUrl = checkoutAckUrl + '?q=';
      rscCommands += '\n:do {\n:local payHandoffAcks ""\n' + payHandoffLines.join('\n') +
        `\n:if ([:len $payHandoffAcks] > 0) do={ /tool fetch url=("${ackUrl}" . $payHandoffAcks) http-header-field="X-Sync-Token:${activeSyncToken}" check-certificate=yes output=none }\n} on-error={}\n`;
    }
  } catch (qErr) {
    console.error('[Cloud-Sync] Error procesando cola Firestore:', qErr.message);
  }

  // 5. Fallback fichas SQLite locales (para lotes locales aún no cubiertos por la cola)
  const ackVoucherIdCodes = [];
  try {
    const unsynced = db.prepare(`
      SELECT v.id, v.code, p.name AS plan_name, p.profile_name, p.duration
      FROM vouchers v
      LEFT JOIN plans p ON v.plan_id = p.id
      WHERE v.mikrotik_synced = 0 AND v.status IN ('available', 'sold')
      ORDER BY v.id ASC
      LIMIT 40
    `).all().filter((v) => !isInFlight(_inFlightSync.vouchers, v.id) && !handledCodes.has(String(v.code || '').trim().toUpperCase()));

    if (unsynced.length > 0) {
      const lines = [];
      unsynced.forEach((v) => {
        const clean = String(v.code || '').trim().toUpperCase();
        if (REGEX_CODE.test(clean)) {
          const prof = resolveEffectiveProfileName({ profile_name: v.profile_name, name: v.plan_name });
          const dur = (v.duration && REGEX_DURATION.test(v.duration)) ? v.duration : '1h';
          if (!REGEX_PROFILE.test(prof) || prof === 'default' || !/^[1-9]\d{0,5}[mhd]$/.test(dur)) return;
          lines.push(`:do { ${buildVerifiedCreate({ code: clean, profile: prof, duration: dur, comment: 'Royota Cloud' })}; :set royAckV ($royAckV . "${v.id},") } on-error={}`);
          ackVouchers.push(v.id);
          ackVoucherIdCodes.push(`${v.id}:${clean}`);
          markInFlight(_inFlightSync.vouchers, v.id);
        }
      });
      if (lines.length) {
        rscCommands += '\n/ip hotspot user\n' + lines.join('\n') + '\n';
      }
    }
  } catch (err) {
    console.error('[Cloud-Sync] Error procesando fichas pendientes:', err.message);
  }

  // 6. IP Bindings SQLite pendientes
  const ackBindingMacs = [];
  const ackRemovalMacs = [];
  try {
    const unsyncedBindings = db.prepare(`
      SELECT id, mac_address, comment, type, address
      FROM ip_bindings
      WHERE mikrotik_synced = 0 AND is_active = 1
      LIMIT 20
    `).all().filter((b) => !isInFlight(_inFlightSync.bindings, b.id) && !handledMacs.has(normalizeMac(b.mac_address)));

    if (unsyncedBindings.length > 0) {
      const lines = [];
      unsyncedBindings.forEach((b) => {
        const cleanMac = normalizeMac(b.mac_address);
        if (!REGEX_MAC.test(cleanMac)) return;
        const cleanType = ['bypassed', 'blocked', 'regular'].includes(b.type) ? b.type : 'bypassed';
        const cleanAddr = (b.address && REGEX_IPV4.test(String(b.address).trim())) ? String(b.address).trim() : '';
        const commClean = sanitizeRouterOsStr(b.comment, 'Royota Cloud', 64);

        let upsertLine;
        try { upsertLine = buildBindingUpsert({ mac: cleanMac, type: cleanType, address: cleanAddr, comment: commClean, ackVar: 'royAckB', ackId: String(b.id) }); } catch (_) { return; }
        lines.push(upsertLine);
        ackBindings.push(b.id);
        ackBindingMacs.push(`${b.id}:${cleanMac}`);
        markInFlight(_inFlightSync.bindings, b.id);
      });
      if (lines.length) {
        rscCommands += '\n/ip hotspot ip-binding\n' + lines.join('\n') + '\n';
      }
    }
  } catch (bErr) {
    console.error('[Cloud-Sync] Error procesando IP Bindings:', bErr.message);
  }

  // 7. Eliminaciones MAC SQLite pendientes
  try {
    const removals = db.prepare('SELECT id, mac_address FROM pending_removals LIMIT 20')
      .all()
      .filter((r) => !isInFlight(_inFlightSync.removals, r.id));

    if (removals.length > 0) {
      const lines = [];
      removals.forEach((r) => {
        const cleanMac = normalizeMac(r.mac_address);
        if (!REGEX_MAC.test(cleanMac)) return;
        lines.push(`:do { remove [find mac-address="${cleanMac}"]; :if ([:len [/ip hotspot ip-binding find where mac-address="${cleanMac}"]] = 0) do={ :set royAckR ($royAckR . "${r.id},") } } on-error={}`);
        ackRemovals.push(r.id);
        ackRemovalMacs.push(`${r.id}:${cleanMac}`);
        markInFlight(_inFlightSync.removals, r.id);
      });
      if (lines.length) {
        rscCommands += '\n/ip hotspot ip-binding\n' + lines.join('\n') + '\n';
      }
    }
  } catch (rErr) {
    console.error('[Cloud-Sync] Error procesando eliminaciones pendientes:', rErr.message);
  }

  // 8. Enviar ACK combinado verificado individualmente (solo lo que pasó verificación en RouterOS)
  if (ackVouchers.length || ackBindings.length || ackRemovals.length || ackQueueIds.length) {
    const baseUrl = process.env.RENDER_EXTERNAL_URL || 'https://royota-bot.onrender.com';
    const sameSet = [ackVouchers, ackVoucherIdCodes, ackBindings, ackBindingMacs, ackRemovals, ackRemovalMacs, ackQueueIds, ackVoucherCodes, ackPayCodes].map((l) => l.join(','));
    let reusedId = null;
    try {
      // Mismo contenido pendiente sin ACK y aún vigente: se reutiliza el lote (sin escrituras nuevas).
      const row = db.prepare(`
        SELECT batch_id FROM pending_sync_batches
        WHERE acked_at IS NULL AND expires_at > ?
          AND voucher_ids = ? AND voucher_id_codes = ? AND binding_ids = ? AND binding_macs = ?
          AND removal_ids = ? AND removal_macs = ? AND queue_ids = ? AND voucher_codes = ? AND pay_pass_codes = ?
        ORDER BY rowid DESC LIMIT 1`).get(sqlTs(Date.now()), ...sameSet);
      if (row) reusedId = row.batch_id;
    } catch (_) { /* sin reutilización */ }
    const batchId = reusedId || randomBytes(8).toString('hex');
    const expiresAtIso = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    let batchPersisted = false;
    if (reusedId) {
      try { db.prepare('UPDATE pending_sync_batches SET expires_at = ? WHERE batch_id = ?').run(sqlTs(Date.now() + 15 * 60 * 1000), batchId); } catch (_) {}
      batchPersisted = true;
    } else try {
      if (hasServiceAccount() && !isFirestoreQuotaBackoffActive()) {
        await createDoc('sync_batches', {
          batch_id: batchId,
          voucher_ids: ackVouchers.join(','),
          voucher_id_codes: ackVoucherIdCodes.join(','),
          binding_ids: ackBindings.join(','),
          binding_macs: ackBindingMacs.join(','),
          removal_ids: ackRemovals.join(','),
          removal_macs: ackRemovalMacs.join(','),
          queue_ids: ackQueueIds.join(','),
          voucher_codes: ackVoucherCodes.join(','),
          pay_pass_codes: ackPayCodes.join(','),
          expires_at: expiresAtIso,
          created_at: new Date().toISOString(),
          acked_at: null,
          attempts: 0,
        }, batchId);
      }
      db.prepare(`
        INSERT INTO pending_sync_batches (batch_id, voucher_ids, binding_ids, removal_ids, queue_ids, voucher_codes, pay_pass_codes, voucher_id_codes, binding_macs, removal_macs, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(batchId, ackVouchers.join(','), ackBindings.join(','), ackRemovals.join(','), ackQueueIds.join(','), ackVoucherCodes.join(','), ackPayCodes.join(','), ackVoucherIdCodes.join(','), ackBindingMacs.join(','), ackRemovalMacs.join(','), sqlTs(Date.now() + 15 * 60 * 1000));
      batchPersisted = true;
    } catch (bInsErr) {
      console.error('[Cloud-Sync] Error persistiendo pending_sync_batches/sync_batches (lote omitido):', bInsErr.message);
      rscCommands = '';
    }
    if (!batchPersisted) {
      res.setHeader('Content-Type', 'text/plain');
      return res.status(500).send('# Error persistiendo lote de sincronizacion\n');
    }
    const initVars = ':local royAckV ""; :local royAckB ""; :local royAckR ""; :local royAckQ ""; :local royAckVC ""; :local royAckPC "";\n';
    const batchGuard = `:global royotaLastBatchId; :if ($royotaLastBatchId = "${batchId}") do={ :error "ROYOTA: lote duplicado" };\n`;
    rscCommands = batchGuard + initVars + rscCommands;
    rscCommands += `\n:if (([:len $royAckV] > 0) || ([:len $royAckB] > 0) || ([:len $royAckR] > 0) || ([:len $royAckQ] > 0)) do={ :do { /tool fetch url=("${baseUrl}/api/mikrotik/sync/ack?batch=${batchId}&v=" . $royAckV . "&b=" . $royAckB . "&r=" . $royAckR . "&q=" . $royAckQ . "&vc=" . $royAckVC . "&pc=" . $royAckPC) http-header-field="X-Sync-Token:${activeSyncToken}" check-certificate=yes output=none; :set royotaLastBatchId "${batchId}" } on-error={} }\n`;
  }

  res.setHeader('Content-Type', 'text/plain');
  const tlsRsc = tlsMigration.nextRsc({
    apiUrl: process.env.RENDER_EXTERNAL_URL || 'https://royota-bot.onrender.com',
    token: req._matchedSyncToken,
    proved: getSettings().sync_mig_proved === '1',
    fromNewScript: Boolean(req._syncAuthViaHeader) && req.query.mig === tlsMigration.currentId(),
  });
  const rotRsc = tokenRotation.nextRsc({
    apiUrl: process.env.RENDER_EXTERNAL_URL || 'https://royota-bot.onrender.com',
    current: config.mikrotik.syncToken,
    next: config.mikrotik.syncTokenNext,
    matched: req._matchedSyncToken,
    viaHeader: req._syncAuthViaHeader,
  });
  let healthRsc = '';
  try {
    // Tras entregar bindings, asegurar enseguida su salida a internet; si no, cada 10 min (se recupera tras un apagón).
    // También cuenta la recarga tras un reinicio: así las reglas de exentos y la lista se rehacen enseguida.
    const touchedBindings = rscCommands.includes('\n/ip hotspot ip-binding\n') || resyncRsc.includes('/ip hotspot ip-binding add');
    if (touchedBindings) _touchedPending = true;
    // Una cosa pesada por SYNC: con las reglas viejas repetidas estas consultas se acumulan sin terminar, así que van después
    // de la limpieza del disco; y no viajan con una tanda de recarga, para que la respuesta no pase de 64 KB.
    const libre = !diskRecovery.busy() && !filterBackup.busy() && !resyncRsc;
    const touched = libre && _touchedPending;
    if (libre) _touchedPending = false;
    const healthBase = process.env.RENDER_EXTERNAL_URL || 'https://royota-bot.onrender.com';
    const exemptNow = libre && routerHealth.exemptDue(touched);
    if (exemptNow) healthRsc += '\n' + buildEquipmentRules() + '\n' + routerHealth.buildExemptRules();
    if (exemptNow || (libre && _shareOffNow)) healthRsc += await shareGuardRsc(healthBase, activeSyncToken);
    if (exemptNow && hourGuardEnabled()) healthRsc += '\n' + buildHourGuard({ apiBase: healthBase, token: activeSyncToken });
    const storageDue = libre && routerHealth.storageReportDue();
    if (storageDue) healthRsc += '\n' + routerHealth.buildStorageReport(healthBase, activeSyncToken);
    if (libre && routerHealth.diskReportDue()) healthRsc += '\n' + routerHealth.buildDiskReport(healthBase, activeSyncToken);
    // La lista de dispositivos autorizados va con el reporte y justo después de entregar bindings (el panel la ve enseguida).
    // Recién reiniciado, el router tiene la lista vieja: no se pide hasta recargar la buena.
    if (libre && routerHealth.bindingsReportDue(touched, storageDue && !rebooted)) {
      healthRsc += '\n' + routerHealth.buildBindingsReport(healthBase, activeSyncToken);
      healthRsc += '\n' + routerHealth.buildDevicesReport(healthBase, activeSyncToken);
    }
    filterBackup.onCommands(rscCommands).catch((e) => console.warn('[Reglas] Firestore:', e.message));
    const reglasRsc = filterBackup.nextRsc({ apiBase: healthBase, token: activeSyncToken, ready: !diskRecovery.busy() && !resyncRsc, idle: libre && !healthRsc && !rscCommands });
    if (reglasRsc) healthRsc += '\n' + reglasRsc;
    // El consumo de internet va solo y de último: si hay otro reporte, espera al siguiente SYNC.
    if (libre && !healthRsc && internetUsage().due()) healthRsc += '\n' + buildInternetReport({ apiBase: healthBase, token: activeSyncToken });
  } catch (eH) { console.error('[RouterHealth] no se pudo preparar:', eH.message); }
  const fullRsc = ((diskRsc ? diskRsc + '\n' : '') + rscCommands + (resyncRsc ? '\n' + resyncRsc : '') + (migProbeRsc || '') + (diagnosticRsc || '') + healthRsc + (tlsRsc ? '\n' + tlsRsc : '') + (rotRsc ? '\n' + rotRsc : '')).trim();
  if (!fullRsc) {
    return res.send('# Royota Cloud: No pending vouchers\n');
  }

  res.send(`# ROYOTA-RSC-V1\n${fullRsc}\n`);
});

// GET /api/mikrotik/admin-audit-log — Historial de operaciones administrativas
router.get('/admin-audit-log', authRequired, superadminRequired, async (req, res) => {
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
  const db = getDb();
  let rows = db.prepare(
    'SELECT id, admin_user, action, target, details, created_at FROM admin_audit_log ORDER BY id DESC LIMIT ?'
  ).all(limit);
  if (rows.length === 0 && hasServiceAccount()) {
    const remote = await listCollection('admin_audit_log', limit).catch(() => []);
    const ins = db.prepare(
      'INSERT OR IGNORE INTO admin_audit_log (admin_user, action, target, details, created_at) VALUES (?, ?, ?, ?, ?)'
    );
    for (const a of remote) {
      if (!a.action) continue;
      ins.run(a.admin_user || 'admin', a.action, a.target || '', a.details || '', a.created_at || new Date().toISOString());
    }
    rows = db.prepare(
      'SELECT id, admin_user, action, target, details, created_at FROM admin_audit_log ORDER BY id DESC LIMIT ?'
    ).all(limit);
  }
  res.json({ ok: true, items: rows });
});

// GET /api/mikrotik/inventory-reconciliation — Conciliación de inventario SQLite / MikroTik
router.get('/inventory-reconciliation', authRequired, superadminRequired, (_req, res) => {
  const db = getDb();
  const byStatus = db.prepare(
    'SELECT status, COUNT(*) AS total, SUM(CASE WHEN mikrotik_synced = 1 THEN 1 ELSE 0 END) AS synced FROM vouchers GROUP BY status'
  ).all();
  const diag = diagnosticState();
  let safeReport = null;
  try {
    if (diag.status === 'done' && diag.report) safeReport = JSON.parse(diag.report);
  } catch (_) {}
  const telemetry = getTelemetrySnapshot();
  res.json({
    ok: true,
    sqlite: byStatus,
    mikrotikDiagnostic: safeReport ? {
      total: safeReport.FICHAS_TOTAL,
      conUso: safeReport.FICHAS_CON_USO,
      sinUso: safeReport.FICHAS_SIN_USO,
      waSinUso: safeReport.WA_SIN_USO,
      paypoolSinUso: safeReport.PAYPOOL_SIN_USO,
    } : null,
    sync: {
      lastSeen: telemetry.lastSeen || null,
      authViaHeader: Boolean(telemetry.authViaHeader),
    },
  });
});

module.exports = router;
