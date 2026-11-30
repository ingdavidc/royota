/**
 * src/routes/mikrotik.js
 * ─────────────────────────────────────────────────────────────
 * Estado, diagnóstico, IP Bindings, Cloud Sync ACK, sanitización
 * anti-inyección RouterOS y colector temporal de auditoría (Opción A).
 */
'use strict';

const { Router } = require('express');
const config     = require('../config');
const { authRequired } = require('../middleware/auth');
const mikrotik   = require('../services/mikrotik-api');
const { getDb, getSettings, setSettings } = require('../database');
const { firestoreFetch, toFirestoreFields } = require('../services/firestore-client');
const { recordTelemetry, getLatestTelemetry, getTelemetrySnapshot } = require('../services/mikrotik-telemetry');
const hardening = require('../services/mikrotik-hardening');
const paymentAccess = require('../services/mikrotik-payment-access');
const { timingSafeEqualStr } = require('../utils/helpers');
const {
  getPlansLive,
  invalidatePlansCache,
  resolveEffectiveProfileName,
  enqueueMikrotikOp,
  getPendingMikrotikOps,
  ackMikrotikOps,
  ensurePoolsStocked,
} = require('../services/firestore-store');

const router = Router();

let _profilesNeedSync = true;
let _auditArmed = false;
let _auditLastDispatchedMs = 0;
let _hardeningAction = null; // 'apply' | 'confirm' | 'rollback' | null
let _hardeningLastDispatchedMs = 0;
let _routerAlignArmed = false;
let _routerAlignLastDispatchedMs = 0;

// Rastrea IDs ya entregados al router en espera de ACK (evita re-inyección repetida en ventanas de 5s)
const _inFlightSync = {
  vouchers: new Map(),
  bindings: new Map(),
  removals: new Map(),
  queue:    new Map(),
};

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
const REGEX_NUM_LIST = /^\d+(,\d+)*$/;
const REGEX_AUDIT_PART = /^raud_[a-z0-9_]+\.(txt|rsc)$/;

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
  if (!expected) {
    console.warn('[MikroTik-Sync] ⚠️ MIKROTIK_SYNC_TOKEN no configurado en variables de entorno.');
    return false;
  }
  const provided = String(req.query.token || req.headers['x-sync-token'] || '');
  return timingSafeEqualStr(provided, expected);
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
router.get('/sync-log', authRequired, (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
  const logs  = getDb().prepare(
    'SELECT * FROM sync_log ORDER BY created_at DESC LIMIT ?'
  ).all(limit);
  res.json(logs);
});

// GET /api/mikrotik/sync/setup-script — Comando Cloud Sync con el token desde entorno (solo Admin)
router.get('/sync/setup-script', authRequired, (req, res) => {
  const tokenPlaceholder = config.mikrotik.syncToken || '<CONFIGURAR_MIKROTIK_SYNC_TOKEN_EN_RENDER>';
  const apiUrl = process.env.RENDER_EXTERNAL_URL || 'https://royota-bot.onrender.com';
  const scriptCmd = `/system script add name="sync-cloud-vouchers" policy=read,write,test source=":global royotaSyncBusy; :if (\\$royotaSyncBusy != true) do={ :set royotaSyncBusy true; :do {\\r\\n :local cpu [/system resource get cpu-load];\\r\\n :local up [/system resource get uptime];\\r\\n :local ver [/system resource get version];\\r\\n :local mem [/system resource get free-memory];\\r\\n /tool fetch url=\\"${apiUrl}/api/mikrotik/sync/vouchers.rsc?token=${tokenPlaceholder}&cpu=\\$cpu&uptime=\\$up&version=\\$ver&mem=\\$mem\\" dst-path=\\"sync.rsc\\" check-certificate=no;\\r\\n :delay 500ms;\\r\\n :local f [/file find name=\\"sync.rsc\\"];\\r\\n :if (\\$f != \\"\\") do={\\r\\n :local fSize [/file get \\$f size];\\r\\n :if (\\$fSize > 40) do={\\r\\n /import file-name=\\"sync.rsc\\";\\r\\n };\\r\\n /file remove \\"sync.rsc\\";\\r\\n };\\r\\n} on-error={}; :set royotaSyncBusy false }"\n\n/system scheduler add interval=5s name="cloud-sync-scheduler" on-event="sync-cloud-vouchers" start-time=startup`;
  res.json({ script: scriptCmd, tokenConfigured: !!config.mikrotik.syncToken });
});

// ── IP BINDINGS (Dispositivos Exentos: Smart TVs, Cámaras, etc.) ──
router.get('/bindings', authRequired, async (req, res) => {
  try {
    const local = getDb().prepare('SELECT * FROM ip_bindings ORDER BY created_at DESC').all();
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
    db.prepare('DELETE FROM ip_bindings WHERE mac_address = ? COLLATE NOCASE').run(cleanMac);
    db.prepare('INSERT INTO pending_removals (mac_address) VALUES (?)').run(cleanMac);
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

    await enqueueMikrotikOp({
      op_id: `BIND_${cleanMac.replace(/:/g, '')}`,
      action: 'set_binding',
      mac: cleanMac,
      address: cleanAddress,
      bind_type: cleanType,
      comment: cleanComment,
    }).catch(() => {});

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
  _profilesNeedSync = true;
  ensurePoolsStocked({ force: true, db }).catch(() => {});
  res.json({ ok: true, plan: cleanName });
});

// ── OPCIÓN A: COLECTOR AUTOMÁTICO DE AUDITORÍA MIKROTIK (SOLO LECTURA) ──
const AUDIT_FILE_SPEC = [
  { key: 'diag_01_resource',   file: 'raud_d01.txt',     cmd: '/system resource print file="raud_d01"' },
  { key: 'diag_02_clock',      file: 'raud_d02.txt',     cmd: '/system clock print file="raud_d02"' },
  { key: 'diag_03_hs_detail',  file: 'raud_d03.txt',     cmd: '/ip hotspot print detail without-paging file="raud_d03"' },
  { key: 'diag_04_hs_prof',    file: 'raud_d04.txt',     cmd: '/ip hotspot profile print without-paging proplist=name,login-by,http-cookie-lifetime,ssl-certificate file="raud_d04"' },
  { key: 'diag_05_uprof_det',  file: 'raud_d05.txt',     cmd: '/ip hotspot user profile print detail without-paging file="raud_d05"' },
  { key: 'diag_06_scripts',    file: 'raud_d06.txt',     cmd: '/system script print without-paging proplist=name,policy,run-count file="raud_d06"' },
  { key: 'diag_09_sched_full', file: 'raud_d09.txt',     cmd: '/system scheduler print without-paging proplist=name,interval,start-date,start-time,next-run,run-count,disabled,policy file="raud_d09"' },
  { key: 'diag_17_ntp',        file: 'raud_d17.txt',     cmd: '/system ntp client print file="raud_d17"' },
  { key: 'cmd_1_hotspot',      file: 'raud_cmd1.txt',    cmd: '/ip hotspot print without-paging proplist=name,profile,keepalive-timeout,addresses-per-mac file="raud_cmd1"' },
  { key: 'cmd_2_hs_profile',   file: 'raud_cmd2.txt',    cmd: '/ip hotspot profile print without-paging proplist=name,login-by,http-cookie-lifetime file="raud_cmd2"' },
  { key: 'cmd_3_hs_uprofile',  file: 'raud_cmd3.txt',    cmd: '/ip hotspot user profile print without-paging proplist=name,shared-users,idle-timeout,keepalive-timeout,session-timeout,add-mac-cookie,mac-cookie-timeout file="raud_cmd3"' },
  { key: 'cmd_4_scheduler',    file: 'raud_cmd4.txt',    cmd: '/system scheduler print without-paging proplist=name,interval,start-time,disabled file="raud_cmd4"' },
  { key: 'cmd_7_scripts',      file: 'raud_cmd7.txt',    cmd: '/system script print without-paging proplist=name,run-count file="raud_cmd7"' },
  { key: 'cmd_8_uprof_hooks',  file: 'raud_cmd8.txt',    cmd: '/ip hotspot user profile print without-paging proplist=name,on-login,on-logout file="raud_cmd8"' },
  { key: 'bridge_export', file: 'raud_bridge.rsc',  cmd: '/interface bridge export file="raud_bridge"' },
  { key: 'bridge_ports',  file: 'raud_bport.txt',   cmd: '/interface bridge port print detail without-paging file="raud_bport"' },
  { key: 'if_list',       file: 'raud_iflist.txt',  cmd: '/interface list member print without-paging file="raud_iflist"' },
  { key: 'ip_address',    file: 'raud_addr.rsc',    cmd: '/ip address export file="raud_addr"' },
  { key: 'ip_dhcp',       file: 'raud_dhcp.rsc',    cmd: '/ip dhcp-server export file="raud_dhcp"' },
  { key: 'hotspot_srv',   file: 'raud_hs.txt',      cmd: '/ip hotspot print detail without-paging file="raud_hs"' },
  { key: 'hotspot_prof',  file: 'raud_hsprof.txt',  cmd: '/ip hotspot profile print detail without-paging file="raud_hsprof"' },
  { key: 'hs_user_prof',  file: 'raud_hsuprof.txt', cmd: '/ip hotspot user profile print without-paging file="raud_hsuprof"' },
  { key: 'hs_active',     file: 'raud_hsact.txt',   cmd: '/ip hotspot active print detail without-paging file="raud_hsact"' },
  { key: 'hs_hosts',      file: 'raud_hshost.txt',  cmd: '/ip hotspot host print without-paging file="raud_hshost"' },
  { key: 'ip_bindings',   file: 'raud_bind.txt',    cmd: '/ip hotspot ip-binding print detail without-paging file="raud_bind"' },
  { key: 'walled_garden', file: 'raud_wg.txt',      cmd: '/ip hotspot walled-garden print without-paging file="raud_wg"' },
  { key: 'walled_ip',     file: 'raud_wgip.txt',    cmd: '/ip hotspot walled-garden ip print without-paging file="raud_wgip"' },
  { key: 'firewall_flt',  file: 'raud_fw.txt',      cmd: '/ip firewall filter print all without-paging file="raud_fw"' },
  { key: 'firewall_nat',  file: 'raud_nat.txt',     cmd: '/ip firewall nat print without-paging file="raud_nat"' },
  { key: 'ip_service',    file: 'raud_svc.txt',     cmd: '/ip service print without-paging file="raud_svc"' },
  { key: 'ip_dns',        file: 'raud_dns.txt',     cmd: '/ip dns print file="raud_dns"' },
  { key: 'ip_route',      file: 'raud_route.txt',   cmd: '/ip route print without-paging file="raud_route"' },
  { key: 'ip_pool',       file: 'raud_pool.txt',    cmd: '/ip pool print detail without-paging file="raud_pool"' },
  { key: 'ipv6_settings', file: 'raud_ipv6.txt',    cmd: '/ipv6 settings print file="raud_ipv6"' },
  { key: 'scheduler',     file: 'raud_sched.txt',   cmd: '/system scheduler print detail without-paging file="raud_sched"' },
];

function buildOneShotAuditRsc(token) {
  const baseUrl = process.env.RENDER_EXTERNAL_URL || 'https://royota-bot.onrender.com';
  const lines = [
    '# ROYOTA One-Shot Read-Only Security Audit',
    ':do {',
  ];
  for (const spec of AUDIT_FILE_SPEC) {
    lines.push(`  :do { ${spec.cmd} } on-error={}`);
  }
  lines.push('  :delay 2000ms');
  const fileList = AUDIT_FILE_SPEC.map((s) => `"${s.file}"`).join(';');
  lines.push(`  :foreach fname in={${fileList}} do={`);
  lines.push('    :local f [/file find name=$fname]');
  lines.push('    :if ($f != "") do={');
  lines.push('      :local body [/file get $f contents]');
  lines.push('      :if ([:len $body] > 0) do={');
  lines.push(`        :do { /tool fetch url="${baseUrl}/api/mikrotik/audit-upload?token=${token}&part=$fname" http-method=post http-header-field="Content-Type: text/plain" http-data=$body check-certificate=no output=none } on-error={}`);
  lines.push('      }');
  lines.push('      :do { /file remove $f } on-error={}');
  lines.push('    }');
  lines.push('  }');
  // Consultas compactas (< 3.5 KB) enviadas directo sin pasar por /file get contents
  lines.push('  :do {');
  lines.push('    :local bkid [/ip hotspot user find name="BK535P"]');
  lines.push('    :local bkn [:len $bkid]');
  lines.push('    :local tot [:len [/ip hotspot user find]]');
  lines.push('    :local cas [:len [/ip hotspot user find comment~"Caseta"]]');
  lines.push('    :local p5b [:len [/ip hotspot user find profile="5 Horas Basico"]]');
  lines.push('    :local cks [/ip hotspot cookie find]');
  lines.push('    :local dhl [:len [/ip dhcp-server lease find]]');
  lines.push('    :local out ("USERS_TOTAL=" . $tot . " CASETA_CMT=" . $cas . " PROF_5HB=" . $p5b . " BK535P_MATCHES=" . $bkn . " COOKIES=" . [:len $cks] . " DHCP_LEASES=" . $dhl . "\\n")');
  lines.push('    :if ($bkn > 0) do={');
  lines.push('      :local bid ($bkid->0)');
  lines.push('      :local bp ""; :do { :set bp [/ip hotspot user get $bid profile] } on-error={}');
  lines.push('      :local bu ""; :do { :set bu [/ip hotspot user get $bid uptime] } on-error={}');
  lines.push('      :local bl ""; :do { :set bl [/ip hotspot user get $bid limit-uptime] } on-error={}');
  lines.push('      :local bd ""; :do { :set bd [/ip hotspot user get $bid disabled] } on-error={}');
  lines.push('      :local bc ""; :do { :set bc [/ip hotspot user get $bid comment] } on-error={}');
  lines.push('      :local pw ""; :do { :set pw [/ip hotspot user get $bid password] } on-error={}');
  lines.push('      :local bi ""; :do { :set bi [/ip hotspot user get $bid bytes-in] } on-error={}');
  lines.push('      :local bo ""; :do { :set bo [/ip hotspot user get $bid bytes-out] } on-error={}');
  lines.push('      :set out ($out . "BK535P: profile=" . $bp . " uptime=" . $bu . " limit=" . $bl . " in=" . $bi . " out=" . $bo . " disabled=" . $bd . " pwdMatch=" . ($pw = "BK535P") . " comment=" . $bc . "\\n")');
  lines.push('    }');
  lines.push('    :if ([:len $cks] > 0) do={');
  lines.push('      :local ckmax ([:len $cks] - 1)');
  lines.push('      :if ($ckmax > 19) do={ :set ckmax 19 }');
  lines.push('      :for i from=0 to=$ckmax do={');
  lines.push('        :local cid ($cks->$i)');
  lines.push('        :local cu ""; :do { :set cu [/ip hotspot cookie get $cid user] } on-error={}');
  lines.push('        :local cm ""; :do { :set cm [/ip hotspot cookie get $cid mac-address] } on-error={}');
  lines.push('        :local ce ""; :do { :set ce [/ip hotspot cookie get $cid expires-in] } on-error={}');
  lines.push('        :set out ($out . "COOKIE[" . $i . "]: user=" . $cu . " mac=" . $cm . " exp=" . $ce . "\\n")');
  lines.push('      }');
  lines.push('    }');
  lines.push(`    /tool fetch url="${baseUrl}/api/mikrotik/audit-upload?token=${token}&part=raud_hsubk.txt" http-method=post http-header-field="Content-Type: text/plain" http-data=$out check-certificate=no output=none`);
  lines.push('  } on-error={}');

  lines.push('  :do {');
  lines.push('    :local allu [/ip hotspot user find]');
  lines.push('    :local nu [:len $allu]');
  lines.push('    :local nup [:len [/ip hotspot user find uptime>0s]]');
  lines.push('    :local ndis [:len [/ip hotspot user find disabled=yes]]');
  lines.push('    :local uout ("TOTAL=" . $nu . " USED=" . $nup . " DISABLED=" . $ndis . "\\n")');
  lines.push('    :if ($nu > 0) do={');
  lines.push('      :local limit $nu');
  lines.push('      :if ($limit > 25) do={ :set limit 25 }');
  lines.push('      :for i from=0 to=($limit - 1) do={');
  lines.push('        :local uid ($allu->$i)');
  lines.push('        :local un ""; :do { :set un [/ip hotspot user get $uid name] } on-error={}');
  lines.push('        :local up ""; :do { :set up [/ip hotspot user get $uid profile] } on-error={}');
  lines.push('        :local uu ""; :do { :set uu [/ip hotspot user get $uid uptime] } on-error={}');
  lines.push('        :local ul ""; :do { :set ul [/ip hotspot user get $uid limit-uptime] } on-error={}');
  lines.push('        :local ud ""; :do { :set ud [/ip hotspot user get $uid disabled] } on-error={}');
  lines.push('        :local uc ""; :do { :set uc [/ip hotspot user get $uid comment] } on-error={}');
  lines.push('        :local row ($i . ": " . $un . " [" . $up . "] up=" . $uu . " lim=" . $ul . " dis=" . $ud . " " . $uc . "\\n")');
  lines.push('        :if (([:len $uout] + [:len $row]) < 3300) do={ :set uout ($uout . $row) }');
  lines.push('      }');
  lines.push('      :if ($nu > 25) do={');
  lines.push('        :local tstart ($nu - 10)');
  lines.push('        :if ($tstart < 25) do={ :set tstart 25 }');
  lines.push('        :set uout ($uout . "--- TAIL ---\\n")');
  lines.push('        :for i from=$tstart to=($nu - 1) do={');
  lines.push('          :local uid ($allu->$i)');
  lines.push('          :local un ""; :do { :set un [/ip hotspot user get $uid name] } on-error={}');
  lines.push('          :local up ""; :do { :set up [/ip hotspot user get $uid profile] } on-error={}');
  lines.push('          :local uu ""; :do { :set uu [/ip hotspot user get $uid uptime] } on-error={}');
  lines.push('          :local ul ""; :do { :set ul [/ip hotspot user get $uid limit-uptime] } on-error={}');
  lines.push('          :local uc ""; :do { :set uc [/ip hotspot user get $uid comment] } on-error={}');
  lines.push('          :local row ($i . ": " . $un . " [" . $up . "] up=" . $uu . " lim=" . $ul . " " . $uc . "\\n")');
  lines.push('          :if (([:len $uout] + [:len $row]) < 3600) do={ :set uout ($uout . $row) }');
  lines.push('        }');
  lines.push('      }');
  lines.push('    }');
  lines.push(`    /tool fetch url="${baseUrl}/api/mikrotik/audit-upload?token=${token}&part=raud_hsu.txt" http-method=post http-header-field="Content-Type: text/plain" http-data=$uout check-certificate=no output=none`);
  lines.push('  } on-error={}');

  lines.push('  :do {');
  lines.push('    :local hslogs [/log find topics~"hotspot"]');
  lines.push('    :local erlogs [/log find topics~"error"]');
  lines.push('    :local nh [:len $hslogs]');
  lines.push('    :local ne [:len $erlogs]');
  lines.push('    :local lout ("LOG_TOTAL=" . [:len [/log find]] . " HS_LOGS=" . $nh . " ERR_LOGS=" . $ne . "\\n")');
  lines.push('    :if ($nh > 0) do={');
  lines.push('      :local start ($nh - 25)');
  lines.push('      :if ($start < 0) do={ :set start 0 }');
  lines.push('      :for i from=$start to=($nh - 1) do={');
  lines.push('        :local lid ($hslogs->$i)');
  lines.push('        :local lt ""; :do { :set lt [/log get $lid time] } on-error={}');
  lines.push('        :local ltp ""; :do { :set ltp [:tostr [/log get $lid topics]] } on-error={}');
  lines.push('        :local lm ""; :do { :set lm [/log get $lid message] } on-error={}');
  lines.push('        :local row ($lt . " [" . $ltp . "] " . $lm . "\\n")');
  lines.push('        :if (([:len $lout] + [:len $row]) < 2600) do={ :set lout ($lout . $row) }');
  lines.push('      }');
  lines.push('    }');
  lines.push('    :if ($ne > 0) do={');
  lines.push('      :set lout ($lout . "--- ERRORS ---\\n")');
  lines.push('      :local start ($ne - 12)');
  lines.push('      :if ($start < 0) do={ :set start 0 }');
  lines.push('      :for i from=$start to=($ne - 1) do={');
  lines.push('        :local lid ($erlogs->$i)');
  lines.push('        :local lt ""; :do { :set lt [/log get $lid time] } on-error={}');
  lines.push('        :local lm ""; :do { :set lm [/log get $lid message] } on-error={}');
  lines.push('        :local row ($lt . " [ERR] " . $lm . "\\n")');
  lines.push('        :if (([:len $lout] + [:len $row]) < 3600) do={ :set lout ($lout . $row) }');
  lines.push('      }');
  lines.push('    }');
  lines.push(`    /tool fetch url="${baseUrl}/api/mikrotik/audit-upload?token=${token}&part=raud_log.txt" http-method=post http-header-field="Content-Type: text/plain" http-data=$lout check-certificate=no output=none`);
  lines.push('  } on-error={}');

  lines.push('  :do {');
  lines.push('    :local s1ids [/system scheduler find where name="reset-midnight-royota"]');
  lines.push('    :local s1out "NOT_FOUND"');
  lines.push('    :if ([:len $s1ids] > 0) do={');
  lines.push('      :set s1out [:tostr [/system scheduler get ($s1ids->0) on-event]]');
  lines.push('      :if ([:len $s1out] = 0) do={ :set s1out "(empty)" }');
  lines.push('    }');
  lines.push(`    /tool fetch url="${baseUrl}/api/mikrotik/audit-upload?token=${token}&part=raud_cmd5.txt" http-method=post http-header-field="Content-Type: text/plain" http-data=$s1out check-certificate=no output=none`);
  lines.push('  } on-error={}');

  lines.push('  :do {');
  lines.push('    :local s2ids [/system scheduler find where name="cloud-sync-scheduler"]');
  lines.push('    :local s2out "NOT_FOUND"');
  lines.push('    :if ([:len $s2ids] > 0) do={');
  lines.push('      :set s2out [:tostr [/system scheduler get ($s2ids->0) on-event]]');
  lines.push('      :if ([:len $s2out] = 0) do={ :set s2out "(empty)" }');
  lines.push('    }');
  lines.push(`    /tool fetch url="${baseUrl}/api/mikrotik/audit-upload?token=${token}&part=raud_cmd6.txt" http-method=post http-header-field="Content-Type: text/plain" http-data=$s2out check-certificate=no output=none`);
  lines.push('  } on-error={}');

  lines.push('  :do {');
  lines.push('    :local scids [/system script find where name="sync-cloud-vouchers"]');
  lines.push('    :local scout "NOT_FOUND"');
  lines.push('    :if ([:len $scids] > 0) do={');
  lines.push('      :set scout [:tostr [/system script get ($scids->0) source]]');
  lines.push('      :if ([:len $scout] = 0) do={ :set scout "(empty)" }');
  lines.push('    }');
  lines.push(`    /tool fetch url="${baseUrl}/api/mikrotik/audit-upload?token=${token}&part=raud_d07.txt" http-method=post http-header-field="Content-Type: text/plain" http-data=$scout check-certificate=no output=none`);
  lines.push('  } on-error={}');

  lines.push('  :do {');
  lines.push('    :local rbids [/system script find where name="royota-hardening-rollback"]');
  lines.push('    :local rbout "NOT_FOUND"');
  lines.push('    :if ([:len $rbids] > 0) do={');
  lines.push('      :set rbout [:tostr [/system script get ($rbids->0) source]]');
  lines.push('      :if ([:len $rbout] = 0) do={ :set rbout "(empty)" }');
  lines.push('    }');
  lines.push(`    /tool fetch url="${baseUrl}/api/mikrotik/audit-upload?token=${token}&part=raud_d08.txt" http-method=post http-header-field="Content-Type: text/plain" http-data=$rbout check-certificate=no output=none`);
  lines.push('  } on-error={}');

  lines.push('  :do {');
  lines.push('    :local c12 [:len [/ip hotspot user find]]');
  lines.push('    :local c13 [:len [/ip hotspot user find where uptime>0s]]');
  lines.push('    :local c14 [:len [/ip hotspot user find where uptime=0s]]');
  lines.push('    :local c15 [:len [/ip hotspot active find]]');
  lines.push('    :local c16 [:len [/ip hotspot cookie find]]');
  lines.push('    :local cntOut ("12_TOTAL_FICHAS=" . $c12 . "\\n13_FICHAS_INICIADAS=" . $c13 . "\\n14_FICHAS_SIN_CONSUMO=" . $c14 . "\\n15_CLIENTES_ACTIVOS=" . $c15 . "\\n16_COOKIES=" . $c16 . "\\n")');
  lines.push(`    /tool fetch url="${baseUrl}/api/mikrotik/audit-upload?token=${token}&part=raud_d12_16.txt" http-method=post http-header-field="Content-Type: text/plain" http-data=$cntOut check-certificate=no output=none`);
  lines.push('  } on-error={}');

  lines.push('  :do {');
  lines.push('    :local pids [/ip hotspot user profile find]');
  lines.push('    :local np [:len $pids]');
  lines.push('    :local p1 ""');
  lines.push('    :local p2 ""');
  lines.push('    :if ($np > 0) do={');
  lines.push('      :for i from=0 to=($np - 1) do={');
  lines.push('        :local pid ($pids->$i)');
  lines.push('        :local pnm ""; :do { :set pnm [:tostr [/ip hotspot user profile get $pid name]] } on-error={}');
  lines.push('        :local pidl ""; :do { :set pidl [:tostr [/ip hotspot user profile get $pid idle-timeout]] } on-error={}');
  lines.push('        :local pka ""; :do { :set pka [:tostr [/ip hotspot user profile get $pid keepalive-timeout]] } on-error={}');
  lines.push('        :local pses ""; :do { :set pses [:tostr [/ip hotspot user profile get $pid session-timeout]] } on-error={}');
  lines.push('        :local psar ""; :do { :set psar [:tostr [/ip hotspot user profile get $pid status-autorefresh]] } on-error={}');
  lines.push('        :local psh ""; :do { :set psh [:tostr [/ip hotspot user profile get $pid shared-users]] } on-error={}');
  lines.push('        :local pmc ""; :do { :set pmc [:tostr [/ip hotspot user profile get $pid add-mac-cookie]] } on-error={}');
  lines.push('        :local pmct ""; :do { :set pmct [:tostr [/ip hotspot user profile get $pid mac-cookie-timeout]] } on-error={}');
  lines.push('        :local prl ""; :do { :set prl [:tostr [/ip hotspot user profile get $pid rate-limit]] } on-error={}');
  lines.push('        :local ptp ""; :do { :set ptp [:tostr [/ip hotspot user profile get $pid transparent-proxy]] } on-error={}');
  lines.push('        :local pol ""; :do { :set pol [:tostr [/ip hotspot user profile get $pid on-login]] } on-error={}');
  lines.push('        :local poo ""; :do { :set poo [:tostr [/ip hotspot user profile get $pid on-logout]] } on-error={}');
  lines.push('        :local row ($i . " name=\\"" . $pnm . "\\" shared-users=" . $psh . " idle-timeout=" . $pidl . " keepalive-timeout=" . $pka . " session-timeout=" . $pses . " status-autorefresh=" . $psar . " add-mac-cookie=" . $pmc . " mac-cookie-timeout=" . $pmct . " rate-limit=\\"" . $prl . "\\" transparent-proxy=" . $ptp . " on-login=[" . $pol . "] on-logout=[" . $poo . "]\\n")');
  lines.push('        :if ($i < 5) do={ :set p1 ($p1 . $row) } else={ :set p2 ($p2 . $row) }');
  lines.push('      }');
  lines.push('    }');
  lines.push(`    :if ([:len $p1] > 0) do={ /tool fetch url="${baseUrl}/api/mikrotik/audit-upload?token=${token}&part=raud_d05a.txt" http-method=post http-header-field="Content-Type: text/plain" http-data=$p1 check-certificate=no output=none }`);
  lines.push(`    :if ([:len $p2] > 0) do={ /tool fetch url="${baseUrl}/api/mikrotik/audit-upload?token=${token}&part=raud_d05b.txt" http-method=post http-header-field="Content-Type: text/plain" http-data=$p2 check-certificate=no output=none }`);
  lines.push('  } on-error={}');

  lines.push('  :do {');
  lines.push('    :local erlogs [/log find where topics~"error"]');
  lines.push('    :local ne [:len $erlogs]');
  lines.push('    :local eout ("ERR_COUNT=" . $ne . "\\n")');
  lines.push('    :if ($ne > 0) do={');
  lines.push('      :local start ($ne - 35)');
  lines.push('      :if ($start < 0) do={ :set start 0 }');
  lines.push('      :for i from=$start to=($ne - 1) do={');
  lines.push('        :local lid ($erlogs->$i)');
  lines.push('        :local lt ""; :do { :set lt [/log get $lid time] } on-error={}');
  lines.push('        :local ltp ""; :do { :set ltp [:tostr [/log get $lid topics]] } on-error={}');
  lines.push('        :local lm ""; :do { :set lm [/log get $lid message] } on-error={}');
  lines.push('        :local row ($lt . " [" . $ltp . "] " . $lm . "\\n")');
  lines.push('        :if (([:len $eout] + [:len $row]) < 3500) do={ :set eout ($eout . $row) }');
  lines.push('      }');
  lines.push('    } else={');
  lines.push('      :set eout "ERR_COUNT=0\\n"');
  lines.push('    }');
  lines.push(`    /tool fetch url="${baseUrl}/api/mikrotik/audit-upload?token=${token}&part=raud_d18.txt" http-method=post http-header-field="Content-Type: text/plain" http-data=$eout check-certificate=no output=none`);
  lines.push('  } on-error={}');

  lines.push('  :do {');
  lines.push('    :local royTLS 0');
  lines.push('    :local royStatus ""');
  lines.push('    :local royData ""');
  lines.push('    :do {');
  lines.push('      :local royResult [/tool fetch url="https://royota-bot.onrender.com/api/health" check-certificate=yes output=user as-value]');
  lines.push('      :set royStatus [:tostr ($royResult->"status")]');
  lines.push('      :set royData [:tostr ($royResult->"data")]');
  lines.push('      :if (($royResult->"status") = "finished") do={ :set royTLS 1 }');
  lines.push('    } on-error={ :set royTLS 0 }');
  lines.push('    :local royTLSNone 0');
  lines.push('    :do { /tool fetch url="https://royota-bot.onrender.com/api/health" check-certificate=yes output=none; :set royTLSNone 1 } on-error={ :set royTLSNone 0 }');
  lines.push('    :local certCnt [:len [/certificate find]]');
  lines.push('    :local tlsOut ("TLS_OK=" . $royTLS . "\\nTLS_NONE_OK=" . $royTLSNone . "\\nSTATUS=" . $royStatus . "\\nCERTS_COUNT=" . $certCnt . "\\nDATA=" . $royData . "\\n")');
  lines.push(`    /tool fetch url="${baseUrl}/api/mikrotik/audit-upload?token=${token}&part=raud_tls.txt" http-method=post http-header-field="Content-Type: text/plain" http-data=$tlsOut check-certificate=no output=none`);
  lines.push('  } on-error={}');

  lines.push('} on-error={}');
  return lines.join('\n') + '\n';
}

// POST /api/mikrotik/audit-upload — Recibe secciones de solo lectura enviadas por el router
router.post('/audit-upload', async (req, res) => {
  if (!verifySyncToken(req)) {
    return res.status(403).json({ error: 'No autorizado' });
  }

  const part = String(req.query.part || '').trim();
  if (!REGEX_AUDIT_PART.test(part)) {
    return res.status(400).json({ error: 'Nombre de sección inválido' });
  }

  const content = typeof req.body === 'string'
    ? req.body
    : (req.body && typeof req.body === 'object' ? JSON.stringify(req.body) : '');

  const settings = getSettings();
  let report = {};
  try {
    report = settings.mikrotik_audit_report ? JSON.parse(settings.mikrotik_audit_report) : {};
  } catch (_) {
    report = {};
  }

  report[part] = content.slice(0, 65_000);
  const updatedAt = new Date().toISOString();
  setSettings({
    mikrotik_audit_done: '1',
    mikrotik_audit_updated_at: updatedAt,
    mikrotik_audit_report: JSON.stringify(report),
  });

  // Espejar también en Firestore para consulta remota
  try {
    await firestoreFetch('/telemetry/mikrotik_audit', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: toFirestoreFields({
          updated_at: updatedAt,
          parts_count: Object.keys(report).length,
          report_json: JSON.stringify(report).slice(0, 800_000),
        }),
      }),
    });
  } catch (_) {}

  console.log(`[MikroTik-Audit] 📥 Sección recibida (${part}, ${content.length} bytes). Total secciones: ${Object.keys(report).length}`);
  res.json({ ok: true, part, bytes: content.length });
});

// GET /api/mikrotik/audit-report — Consultar reporte recolectado (Admin autenticado)
router.get('/audit-report', authRequired, (req, res) => {
  const s = getSettings();
  let report = {};
  try {
    report = s.mikrotik_audit_report ? JSON.parse(s.mikrotik_audit_report) : {};
  } catch (_) {}
  res.json({
    done: s.mikrotik_audit_done === '1',
    updated_at: s.mikrotik_audit_updated_at || null,
    parts_received: Object.keys(report),
    report,
  });
});

// POST /api/mikrotik/audit-trigger — Re-armar recolección única de auditoría (Admin autenticado)
router.post('/audit-trigger', authRequired, (req, res) => {
  _auditArmed = true;
  _auditLastDispatchedMs = 0;
  setSettings({ mikrotik_audit_done: '0' });
  res.json({ ok: true, message: 'Auditoría one-shot armada para el próximo pulso único del router.' });
});

// POST /api/mikrotik/hardening-trigger — Desplegar hardening controlado con auto-rollback 3 min
router.post('/hardening-trigger', authRequired, async (req, res) => {
  _hardeningAction = 'apply';
  _hardeningLastDispatchedMs = 0;
  const state = await hardening.saveHardeningState('armed', 'Despliegue controlado armado; esperando próximo pulso Cloud Sync.');
  res.json({ ok: true, ...state });
});

// POST /api/mikrotik/hardening-confirm — Confirmar hardening validado y desarmar guardia auto-rollback
router.post('/hardening-confirm', authRequired, async (req, res) => {
  _hardeningAction = 'confirm';
  _hardeningLastDispatchedMs = 0;
  const state = await hardening.saveHardeningState('confirm_armed', 'Confirmación armada para desactivar guardia auto-rollback.');
  res.json({ ok: true, ...state });
});

// POST /api/mikrotik/hardening-rollback — Forzar rollback remoto inmediato en el próximo pulso
router.post('/hardening-rollback', authRequired, async (req, res) => {
  _hardeningAction = 'rollback';
  _hardeningLastDispatchedMs = 0;
  const state = await hardening.saveHardeningState('rollback_armed', 'Rollback remoto armado para el próximo pulso.');
  res.json({ ok: true, ...state });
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

  const lines = [
    '# ROYOTA One-Shot Safe Router Alignment',
    ':do {',
    '  /ip hotspot user profile',
    '  :if ([:len [find name="royota-pay"]] = 0) do={ add name="royota-pay" rate-limit="1M/1M" shared-users=1 keepalive-timeout=2m status-autorefresh=1m transparent-proxy=no } else={ set [find name="royota-pay"] rate-limit="1M/1M" shared-users=1 keepalive-timeout=2m }',
    '  :do { /ip hotspot set [find name="hotspot1"] keepalive-timeout=none addresses-per-mac=2 } on-error={}',
    '  :do { /ip hotspot profile set [find name="hsprof-royota"] login-by=cookie,http-chap,http-pap http-cookie-lifetime=1d } on-error={}',
    '  :do { /ip dhcp-server set [find name="dhcp-hotspot"] lease-time=12h } on-error={}',
    '  :do { /system scheduler set [find name="cloud-sync-scheduler"] interval=5s } on-error={}',
    '  :do { /system scheduler set [find name="reset-midnight-royota"] on-event=":do { /ip hotspot active remove [find] } on-error={}; :do { /ip hotspot cookie remove [find] } on-error={}; :do { /ip hotspot user remove [find uptime>0s] } on-error={}; :do { /ip hotspot user remove [find comment~\\"Cortesia\\"] } on-error={}; :do { /ip hotspot user remove [find comment~\\"WA-\\"] } on-error={}; :do { /ip hotspot user remove [find comment~\\"PAYPOOL\\" and uptime>0s] } on-error={}; :log info \\"ROYOTA: Limpieza de medianoche completada.\\"" } on-error={}',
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

  lines.push(`  :do { /tool fetch url="${baseUrl}/api/mikrotik/sync/ack?token=${token}&align=1" check-certificate=no output=none } on-error={}`);
  lines.push('} on-error={}');
  return lines.join('\n') + '\n';
}

router.post('/sync/align-router', (req, res) => {
  // Permite admin autenticado o token de sincronización para ejecución automatizada segura
  let authorized = false;
  if (verifySyncToken(req)) {
    authorized = true;
  } else {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      return authRequired(req, res, () => {
        _routerAlignArmed = true;
        _profilesNeedSync = true;
        return res.json({ ok: true, message: 'Alineación one-shot de MikroTik armada para el próximo tick (<=5s).' });
      });
    }
  }
  if (!authorized) {
    return res.status(401).json({ error: 'No autorizado' });
  }
  _routerAlignArmed = true;
  _profilesNeedSync = true;
  return res.json({ ok: true, message: 'Alineación one-shot de MikroTik armada para el próximo tick (<=5s).' });
});

router.get('/sync/ack', async (req, res) => {
  if (!verifySyncToken(req)) {
    return res.status(403).send('# unauthorized\n');
  }
  const db = getDb();
  const vRaw  = String(req.query.v || '').trim();
  const bRaw  = String(req.query.b || '').trim();
  const rRaw  = String(req.query.r || '').trim();
  const qRaw  = String(req.query.q || '').trim();
  const vcRaw = String(req.query.vc || '').trim();
  const pcRaw = String(req.query.pc || '').trim();
  paymentAccess.acknowledgePaymentAccess(String(req.query.payment_access || ''));

  try {
    if (REGEX_NUM_LIST.test(vRaw)) {
      const ids = vRaw.split(',').map((n) => parseInt(n, 10)).filter((n) => n > 0);
      if (ids.length) {
        const ph = ids.map(() => '?').join(',');
        db.prepare(`UPDATE vouchers SET mikrotik_synced = 1 WHERE id IN (${ph})`).run(...ids);
        ids.forEach((id) => _inFlightSync.vouchers.delete(id));
      }
    }
    if (REGEX_NUM_LIST.test(bRaw)) {
      const ids = bRaw.split(',').map((n) => parseInt(n, 10)).filter((n) => n > 0);
      if (ids.length) {
        const ph = ids.map(() => '?').join(',');
        db.prepare(`UPDATE ip_bindings SET mikrotik_synced = 1 WHERE id IN (${ph})`).run(...ids);
        ids.forEach((id) => _inFlightSync.bindings.delete(id));
      }
    }
    if (REGEX_NUM_LIST.test(rRaw)) {
      const ids = rRaw.split(',').map((n) => parseInt(n, 10)).filter((n) => n > 0);
      if (ids.length) {
        const ph = ids.map(() => '?').join(',');
        db.prepare(`DELETE FROM pending_removals WHERE id IN (${ph})`).run(...ids);
        ids.forEach((id) => _inFlightSync.removals.delete(id));
      }
    }

    const opIds = REGEX_OP_LIST.test(qRaw)
      ? qRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const voucherCodes = REGEX_CODE_LIST.test(vcRaw)
      ? vcRaw.split(',').map((s) => s.trim().toUpperCase()).filter((c) => REGEX_CODE.test(c))
      : [];
    const payPassCodes = REGEX_CODE_LIST.test(pcRaw)
      ? pcRaw.split(',').map((s) => s.trim().toUpperCase()).filter((c) => REGEX_CODE.test(c))
      : [];

    if (opIds.length || voucherCodes.length || payPassCodes.length) {
      opIds.forEach((id) => _inFlightSync.queue.delete(id));
      await ackMikrotikOps({ opIds, voucherCodes, payPassCodes, db });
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
  }
  res.setHeader('Content-Type', 'text/plain');
  res.send('# ack ok\n');
});

// GET /api/mikrotik/sync/vouchers.rsc — Descargado autónomamente por el MikroTik (Token requerido)
router.get('/sync/vouchers.rsc', async (req, res) => {
  if (!verifySyncToken(req)) {
    return res.status(403).send('# Error: Acceso no autorizado a la cola de aprovisionamiento\n');
  }

  const version = req.query.version || req.query.v;
  const uptime  = req.query.uptime  || req.query.u;
  const cpu     = req.query.cpu     || req.query.c;
  const mem     = req.query.mem     || req.query.m;

  const prev = getTelemetrySnapshot();
  recordTelemetry({
    lastSeen: new Date().toISOString(),
    version: version ? `RouterOS ${sanitizeRouterOsStr(version, 'v7', 24)}` : (prev.version || 'RouterOS v7.25.1'),
    uptime: uptime ? sanitizeRouterOsStr(uptime, 'Activo', 32) : (prev.uptime || 'Activo'),
    cpuLoad: cpu !== undefined ? (parseInt(cpu, 10) || 0) : (prev.cpuLoad || 3),
    freeMemory: mem !== undefined ? (parseInt(mem, 10) || 0) : (prev.freeMemory || 524288000),
    totalMemory: 1073741824,
    ip: req.headers['x-forwarded-for'] || req.socket.remoteAddress,
  });

  const db = getDb();
  let rscCommands = '';
  const checkoutAckUrl = (process.env.RENDER_EXTERNAL_URL || 'https://royota-bot.onrender.com') +
    '/api/mikrotik/sync/ack?token=' + encodeURIComponent(config.mikrotik.syncToken);
  if (paymentAccess.paymentAccessInstallDue()) {
    rscCommands += paymentAccess.buildPaymentAccessInstall(checkoutAckUrl) + '\n';
    rscCommands += paymentAccess.buildCheckoutCleanup(checkoutAckUrl) + '\n';
  }

  // 1. Despliegue/confirmación/rollback one-shot de hardening controlado (prioritario, 1 disparo)
  let dispatchedHardening = false;
  try {
    if (_hardeningAction && (Date.now() - _hardeningLastDispatchedMs) > 15_000) {
      const action = _hardeningAction;
      _hardeningAction = null;
      _hardeningLastDispatchedMs = Date.now();
      dispatchedHardening = true;
      if (action === 'apply') {
        rscCommands += hardening.buildOneShotHardeningRsc(config.mikrotik.syncToken) + '\n';
        hardening.saveHardeningState('dispatched', 'Script de hardening con guardia 3-min enviado al router.').catch(() => {});
      } else if (action === 'confirm') {
        rscCommands += hardening.buildOneShotHardeningConfirmRsc(config.mikrotik.syncToken) + '\n';
      } else if (action === 'rollback') {
        rscCommands += hardening.buildOneShotHardeningRollbackRsc(config.mikrotik.syncToken) + '\n';
      }
      console.log(`[MikroTik-Hardening] 📡 Script one-shot (${action}) enviado al router.`);
    }
  } catch (err) {
    console.warn('[MikroTik-Hardening] Aviso preparando script:', err.message);
  }

  // 2. Alineación one-shot o Colector de auditoría Opción A
  let dispatchedControl = dispatchedHardening;
  try {
    if (!dispatchedControl && _routerAlignArmed && (Date.now() - _routerAlignLastDispatchedMs) > 15_000) {
      _routerAlignArmed = false;
      _routerAlignLastDispatchedMs = Date.now();
      dispatchedControl = true;
      rscCommands += buildOneShotRouterAlignRsc(config.mikrotik.syncToken) + '\n';
      console.log('[MikroTik-Align] 📡 Script seguro de alineación enviado al router.');
    }
  } catch (err) {
    console.warn('[MikroTik-Align] Aviso preparando alineación:', err.message);
  }

  try {
    if (!dispatchedControl && _auditArmed && (Date.now() - _auditLastDispatchedMs) > 120_000) {
      _auditArmed = false;
      _auditLastDispatchedMs = Date.now();
      rscCommands += buildOneShotAuditRsc(config.mikrotik.syncToken) + '\n';
      console.log('[MikroTik-Audit] 📡 Instrucción one-shot de auditoría enviada al router (1 disparo).');
    }
  } catch (err) {
    console.warn('[MikroTik-Audit] Aviso preparando colector:', err.message);
  }

  // 3. Sincronizar perfiles Hotspot SIN parámetro comment= (RouterOS v7 prohíbe comment en profile)
  if (_profilesNeedSync) {
    try {
      const activePlans = await getPlansLive({ db });
      const seenProfiles = new Set();
      rscCommands += '/ip hotspot user profile\n';
      rscCommands += ':if ([:len [find name="royota-pay"]] = 0) do={ add name="royota-pay" rate-limit="1M/1M" shared-users=1 keepalive-timeout=2m status-autorefresh=1m transparent-proxy=no } else={ set [find name="royota-pay"] rate-limit="1M/1M" shared-users=1 }\n';
      seenProfiles.add('royota-pay');

      for (const p of activePlans) {
        const effName = resolveEffectiveProfileName(p);
        const speed = String(p.speed_limit || '5M/5M').trim();
        if (!effName || seenProfiles.has(effName) || !REGEX_PROFILE.test(effName) || !REGEX_SPEED.test(speed)) continue;
        seenProfiles.add(effName);
        const shared = Math.min(20, Math.max(1, parseInt(p.shared_users, 10) || 1));
        rscCommands += `:if ([:len [find name="${effName}"]] = 0) do={ add name="${effName}" rate-limit="${speed}" shared-users=${shared} idle-timeout=none keepalive-timeout=none status-autorefresh=1m add-mac-cookie=yes mac-cookie-timeout=3d transparent-proxy=no } else={ set [find name="${effName}"] rate-limit="${speed}" shared-users=${shared} idle-timeout=none keepalive-timeout=none status-autorefresh=1m add-mac-cookie=yes mac-cookie-timeout=3d transparent-proxy=no }\n`;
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
    const ops = (await getPendingMikrotikOps({ db })).filter((op) => !isInFlight(_inFlightSync.queue, op.op_id));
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
        userAddLines.push(`:do { add name="${clean}" password="${clean}" profile="${prof}" limit-uptime="${dur}" comment="${comm}" } on-error={ :do { add name="${clean}" password="${clean}" profile="default" limit-uptime="${dur}" comment="${comm}" } on-error={} }`);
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
        const checkoutScript = paymentAccess.buildCheckoutUser(op, checkoutAckUrl);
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
        userRemoveLines.push(`:do { /ip hotspot user remove [find name="${clean}"] } on-error={}`);
        ackQueueIds.push(op.op_id);
        markInFlight(_inFlightSync.queue, op.op_id);
      } else if (op.action === 'set_binding') {
        const cleanMac = normalizeMac(op.mac);
        if (!REGEX_MAC.test(cleanMac)) continue;
        const cleanType = ['bypassed', 'blocked', 'regular'].includes(op.bind_type) ? op.bind_type : 'bypassed';
        const cleanAddr = (op.address && REGEX_IPV4.test(String(op.address).trim())) ? String(op.address).trim() : '';
        const addrClause = cleanAddr ? ` address="${cleanAddr}"` : '';
        const commClean = sanitizeRouterOsStr(op.comment, 'Dispositivo Exento', 64);
        bindingLines.push(`:do { add mac-address="${cleanMac}" type=${cleanType}${addrClause} comment="${commClean}" server=all } on-error={ :do { set [find mac-address="${cleanMac}"] type=${cleanType}${addrClause} comment="${commClean}" } on-error={} }`);
        ackQueueIds.push(op.op_id);
        handledMacs.add(cleanMac);
        markInFlight(_inFlightSync.queue, op.op_id);
      }
    }

    if (userAddLines.length) rscCommands += '\n/ip hotspot user\n' + userAddLines.join('\n') + '\n';
    if (userRemoveLines.length) rscCommands += '\n' + userRemoveLines.join('\n') + '\n';
    if (bindingLines.length) rscCommands += '\n/ip hotspot ip-binding\n' + bindingLines.join('\n') + '\n';
    if (payHandoffLines.length) {
      const ackUrl = checkoutAckUrl + '&q=';
      rscCommands += '\n:do {\n:local payHandoffAcks ""\n' + payHandoffLines.join('\n') +
        `\n:if ([:len $payHandoffAcks] > 0) do={ /tool fetch url=("${ackUrl}" . $payHandoffAcks) check-certificate=no output=none }\n} on-error={}\n`;
    }
  } catch (qErr) {
    console.error('[Cloud-Sync] Error procesando cola Firestore:', qErr.message);
  }

  // 5. Fallback fichas SQLite locales (para lotes locales aún no cubiertos por la cola)
  try {
    const unsynced = db.prepare(`
      SELECT v.id, v.code, p.name AS plan_name, p.profile_name, p.duration
      FROM vouchers v
      LEFT JOIN plans p ON v.plan_id = p.id
      WHERE v.mikrotik_synced = 0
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
          lines.push(`:do { add name="${clean}" password="${clean}" profile="${prof}" limit-uptime="${dur}" comment="Royota Cloud" } on-error={ :do { add name="${clean}" password="${clean}" profile="default" limit-uptime="${dur}" comment="Royota Cloud" } on-error={} }`);
          ackVouchers.push(v.id);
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
        const addrClause = cleanAddr ? ` address="${cleanAddr}"` : '';
        const commClean = sanitizeRouterOsStr(b.comment, 'Royota Cloud', 64);

        lines.push(`:do { add mac-address="${cleanMac}" type=${cleanType}${addrClause} comment="${commClean}" server=all } on-error={ :do { set [find mac-address="${cleanMac}"] type=${cleanType}${addrClause} comment="${commClean}" } on-error={} }`);
        ackBindings.push(b.id);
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
        lines.push(`:do { remove [find mac-address="${cleanMac}"] } on-error={}`);
        ackRemovals.push(r.id);
        markInFlight(_inFlightSync.removals, r.id);
      });
      if (lines.length) {
        rscCommands += '\n/ip hotspot ip-binding\n' + lines.join('\n') + '\n';
      }
    }
  } catch (rErr) {
    console.error('[Cloud-Sync] Error procesando eliminaciones pendientes:', rErr.message);
  }

  // 8. Enviar ACK combinado
  if (ackVouchers.length || ackBindings.length || ackRemovals.length || ackQueueIds.length) {
    const baseUrl = process.env.RENDER_EXTERNAL_URL || 'https://royota-bot.onrender.com';
    const qs = [
      `token=${config.mikrotik.syncToken}`,
      ackVouchers.length ? `v=${ackVouchers.join(',')}` : '',
      ackBindings.length ? `b=${ackBindings.join(',')}` : '',
      ackRemovals.length ? `r=${ackRemovals.join(',')}` : '',
      ackQueueIds.length ? `q=${ackQueueIds.join(',')}` : '',
      ackVoucherCodes.length ? `vc=${ackVoucherCodes.join(',')}` : '',
      ackPayCodes.length ? `pc=${ackPayCodes.join(',')}` : '',
    ].filter(Boolean).join('&');
    const ackUrl = `${baseUrl}/api/mikrotik/sync/ack?${qs}`;
    rscCommands += `\n:do { /tool fetch url="${ackUrl}" check-certificate=no output=none } on-error={}\n`;
  }

  res.setHeader('Content-Type', 'text/plain');
  if (!rscCommands.trim()) {
    return res.send('# Royota Cloud: No pending vouchers\n');
  }

  res.send(rscCommands);
});

module.exports = router;
