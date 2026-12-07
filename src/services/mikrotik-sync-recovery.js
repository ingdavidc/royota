/**
 * src/services/mikrotik-sync-recovery.js
 * ─────────────────────────────────────────────────────────────
 * Migración segura del sincronizador SYNC a TLS + X-Sync-Token con:
 * - Serializador seguro RouterOS (escapeRouterOsString)
 * - Comprobación previa (NTP y certificado) antes de cambiar nada
 * - Respaldo verificado del código del SYNC; no se modifican permisos ni programadores
 * - Vigilante independiente del reloj que restaura si no llega la confirmación
 * - Confirmación vinculada localmente al migrationId activo
 */
'use strict';

function assertSafeSyncParams(apiUrl, token) {
  const url = new URL(apiUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('URL HTTPS incompatible para sincronización');
  }
  if (!/^[A-Za-z0-9._~+/=\-]{8,256}$/.test(token || '')) {
    throw new Error('Token de sincronización incompatible');
  }
  return url.origin;
}

function escapeRouterOsString(str) {
  return String(str || '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

function buildSafeSyncMigrationRsc({ apiUrl, token, migrationId = '', probeToken = '', requireNtp = true }) {
  const origin = assertSafeSyncParams(apiUrl, token);
  const migId = migrationId || '0000000000000000';
  if (!/^[a-f0-9]{16,32}$/.test(migId)) throw new Error('migrationId inválido');
  if (probeToken && !/^[a-f0-9]{16,32}$/.test(probeToken)) throw new Error('probeToken inválido');

  const probeQs = probeToken ? `&mig=${migId}&probe=${probeToken}` : '';
  const newSourceRaw = [
    ':global royotaSyncBusy;',
    ':if ($royotaSyncBusy != true) do={',
    '  :set royotaSyncBusy true;',
    '  :do {',
    '    :do { /file remove [find where name="sync.tmp.rsc"] } on-error={};',
    '    :local cpu [/system resource get cpu-load];',
    '    :local up [/system resource get uptime];',
    '    :local ver [/system resource get version];',
    '    :local mem [/system resource get free-memory];',
    `    /tool fetch url="${origin}/api/mikrotik/sync/vouchers.rsc?cpu=$cpu&uptime=$up&version=$ver&mem=$mem${probeQs}" http-header-field="X-Sync-Token:${token}" dst-path="sync.tmp.rsc" check-certificate=yes;`,
    '    :delay 500ms;',
    '    :local f [/file find where name="sync.tmp.rsc"];',
    '    :if ($f != "") do={',
    '      :local fSize [/file get $f size];',
    '      :if ($fSize > 40) do={',
    '        :local head [:pick [/file get $f contents] 0 15];',
    '        :if ($head = "# ROYOTA-RSC-V1") do={ /import file-name="sync.tmp.rsc"; };',
    '      };',
    '      :do { /file remove $f } on-error={};',
    '    };',
    '  } on-error={ :do { /file remove [find where name="sync.tmp.rsc"] } on-error={}; :log error "ROYOTA: fallo ciclo sync TLS" };',
    '  :set royotaSyncBusy false;',
    '}',
  ].join('\r\n');

  // Vigilante sin reloj: cuenta sus propias ejecuciones (30 s x 6 = 3 min), sobrevive a reinicios y solo restaura el código del SYNC.
  // La migración NO cambia permisos ni el programador del SYNC, así que la reversión tampoco necesita permisos extra.
  const watchdogEventRaw = [
    ':local wd [/system scheduler find where name="royota-sync-watchdog"];',
    ':local c [/system scheduler get $wd comment];',
    ':local p [:find $c ":N:"];',
    ':local n ([:tonum [:pick $c ($p + 3) [:len $c]]] + 1);',
    ':if ($n >= 6) do={',
    '  /system script set [find where name="sync-cloud-vouchers"] source=[/system script get [find where name="sync-cloud-vouchers-backup"] source];',
    '  :global royotaSyncBusy; :set royotaSyncBusy false;',
    '  :log warning "ROYOTA: sync-cloud-vouchers restaurado por el vigilante";',
    '  /system scheduler remove $wd;',
    '} else={ /system scheduler set $wd comment=([:pick $c 0 ($p + 3)] . $n) }',
  ].join(' ');

  const ackUrl = `${origin}/api/mikrotik/sync/ack`;
  const ackCmd = (q) => `/tool fetch url="${ackUrl}?${q}" http-header-field="X-Sync-Token:${token}" output=none`;

  return [
    '# ROYOTA Safe SYNC Migration v2',
    ':do {',
    '  :if ([:len [/system scheduler find where name="royota-sync-watchdog"]] > 0) do={ :error "ROYOTA: recuperacion activa en curso" };',
    '  :if ([:tonum [:pick [/system clock get date] 0 4]] < 2026) do={ :error "ROYOTA: reloj invalido" };',
    ...(requireNtp ? ['  :if ([:tostr [/system ntp client get status]] != "synchronized") do={ :error "ROYOTA: NTP sin sincronizar" };'] : []),
    `  /tool fetch url="${origin}/api/health" check-certificate=yes output=none;`,
    '  :local curId [/system script find where name="sync-cloud-vouchers"];',
    '  :if ([:len $curId] != 1) do={ :error "ROYOTA: sync-cloud-vouchers no existe" };',
    '  :local curSrc [/system script get $curId source];',
    '  :local pol [/system script get $curId policy];',
    '  :local bkId [/system script find where name="sync-cloud-vouchers-backup"];',
    '  :if ([:len $bkId] = 0) do={ /system script add name="sync-cloud-vouchers-backup" policy=$pol source=$curSrc } else={ /system script set $bkId source=$curSrc };',
    '  :if ([/system script get [find where name="sync-cloud-vouchers-backup"] source] != $curSrc) do={ :error "ROYOTA: respaldo no verificado" };',
    `  /system scheduler add name="royota-sync-watchdog" interval=30s policy=$pol comment="MIG:${migId}:N:0" on-event="${escapeRouterOsString(watchdogEventRaw)}";`,
    `  /system script set $curId source="${escapeRouterOsString(newSourceRaw)}";`,
    `  :do { ${ackCmd(`recovery=armed&mig=${migId}`)} check-certificate=yes } on-error={};`,
    '} on-error={',
    '  :log error "ROYOTA: migracion TLS no aplicada";',
    `  :do { ${ackCmd('tls=failed')} check-certificate=no } on-error={};`,
    '}',
  ].join('\n') + '\n';
}

function buildSyncRecoveryConfirmRsc(migrationId) {
  if (!migrationId || !/^[a-f0-9]{16,32}$/.test(migrationId)) {
    throw new Error('migrationId requerido para confirmar recuperación');
  }
  return [
    ':do {',
    `  :local wdId [/system scheduler find where name="royota-sync-watchdog" and comment~"MIG:${migrationId}:"];`,
    '  :if ([:len $wdId] = 0) do={ :error "ROYOTA: watchdog no corresponde a la migracion activa" };',
    '  /system scheduler remove $wdId;',
    `  :log info "ROYOTA: migracion ${migrationId} confirmada; watchdog desarmado.";`,
    '} on-error={ :log error "ROYOTA: error desarmando watchdog" }',
  ].join('\n') + '\n';
}

module.exports = {
  assertSafeSyncParams,
  escapeRouterOsString,
  buildSafeSyncMigrationRsc,
  buildSyncRecoveryConfirmRsc,
};
