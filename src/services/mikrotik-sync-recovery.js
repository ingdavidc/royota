/**
 * src/services/mikrotik-sync-recovery.js
 * ─────────────────────────────────────────────────────────────
 * Migración segura del sincronizador SYNC a TLS + X-Sync-Token con:
 * - Serializador seguro RouterOS (escapeRouterOsString)
 * - Snapshot estático/persistente de TODOS los atributos modificados (sin interpolación insegura)
 * - Validación de reloj NTP antes de armar el watchdog
 * - Watchdog con plazo absoluto persistente ante reinicios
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

function buildSafeSyncMigrationRsc({ apiUrl, token, migrationId = '', probeToken = '' }) {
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

  // Script estático de restauración: lee directamente los scripts/comentarios de respaldo sin interpolar $sEvt.
  const restoreScriptStatic = [
    ':local bk [/system script find where name="sync-cloud-vouchers-backup"];',
    ':local origSrc [/system script get $bk source];',
    ':local meta [/system script get $bk comment];',
    ':local sep1 [:find $meta "|"];',
    ':local origPol [:pick $meta 0 $sep1];',
    ':local origDont [:pick $meta ($sep1 + 1) [:len $meta]];',
    '/system script set [find where name="sync-cloud-vouchers"] source=$origSrc policy=[:toarray $origPol] dont-require-permissions=($origDont = "true");',
    ':local se [/system script find where name="sync-cloud-sched-event"];',
    ':local origEvt [/system script get $se source];',
    ':local smeta [/system script get $se comment];',
    ':local p1 [:find $smeta "|"];',
    ':local p2 [:find $smeta "|" ($p1 + 1)];',
    ':local p3 [:find $smeta "|" ($p2 + 1)];',
    ':local sInt [:pick $smeta 0 $p1];',
    ':local sTime [:pick $smeta ($p1 + 1) $p2];',
    ':local sDis [:pick $smeta ($p2 + 1) $p3];',
    ':local sPol [:pick $smeta ($p3 + 1) [:len $smeta]];',
    '/system scheduler set [find where name="cloud-sync-scheduler"] interval=$sInt start-time=$sTime disabled=($sDis = "true") on-event=$origEvt policy=[:toarray $sPol];',
  ].join(' ');

  const watchdogEventRaw = [
    ':do {',
    '  :local wdId [/system scheduler find where name="royota-sync-watchdog"];',
    '  :if ([:len $wdId] > 0) do={',
    '    :local cmt [/system scheduler get $wdId comment];',
    '    :local expPos [:find $cmt ":EXP:"];',
    '    :if ([:typeof $expPos] = "num") do={',
    '      :local expEpoch [:tonum [:pick $cmt ($expPos + 5) [:len $cmt]]];',
    '      :local nowDate [/system clock get date];',
    '      :local nowYear [:tonum [:pick $nowDate 0 4]];',
    '      :local nowEpoch ([:tonsec [:timestamp]] / 1000000000);',
    '      :if ($nowYear < 2026 || $nowEpoch < 1767225600) do={',
    '        :log warning "ROYOTA: reloj sin sincronizar en watchdog";',
    '      } else={',
    '        :if ([:typeof $expEpoch] = "num" && $nowEpoch >= $expEpoch) do={',
    '          /system script run "sync-cloud-sched-backup";',
    '          :global royotaSyncBusy; :set royotaSyncBusy false;',
    '          /system scheduler remove $wdId;',
    '          :log warning "ROYOTA: sync-cloud-vouchers restaurado exactamente por watchdog";',
    '        };',
    '      };',
    '    };',
    '  };',
    '} on-error={ :log error "ROYOTA: error ejecutando watchdog de restauracion" };',
  ].join(' ');

  return [
    '# ROYOTA Safe SYNC Migration (Static Safe Restore + Clock-Validated Watchdog)',
    ':do {',
    '  :if ([:len [/system scheduler find where name="royota-sync-watchdog"]] > 0) do={ :error "ROYOTA: recuperacion activa en curso" };',
    '  :local nowDate [/system clock get date];',
    '  :local nowYear [:tonum [:pick $nowDate 0 4]];',
    '  :local nowEpoch ([:tonsec [:timestamp]] / 1000000000);',
    '  :if ($nowYear < 2026 || $nowEpoch < 1767225600) do={ :error "ROYOTA: reloj sin sincronizar; migracion abortada" };',
    '  :local curId [/system script find where name="sync-cloud-vouchers"];',
    '  :if ([:len $curId] = 0) do={ :error "ROYOTA: sync-cloud-vouchers no existe" };',
    '  :local schedId [/system scheduler find where name="cloud-sync-scheduler"];',
    '  :if ([:len $schedId] = 0) do={ :error "ROYOTA: cloud-sync-scheduler no existe" };',
    '  :local curSrc [/system script get $curId source];',
    '  :local curPol ""; :foreach x in=[/system script get $curId policy] do={ :if ([:len $curPol] > 0) do={ :set curPol ($curPol . "," . $x) } else={ :set curPol $x } };',
    '  :local curDont [:tostr [/system script get $curId dont-require-permissions]];',
    '  :local curMeta ($curPol . "|" . $curDont);',
    '  :local bkId [/system script find where name="sync-cloud-vouchers-backup"];',
    '  :if ([:len $bkId] = 0) do={',
    '    /system script add name="sync-cloud-vouchers-backup" policy=read,write,test,ftp,policy comment=$curMeta source=$curSrc;',
    '  } else={',
    '    /system script set $bkId policy=read,write,test,ftp,policy comment=$curMeta source=$curSrc;',
    '  };',
    '  :local sInt [:tostr [/system scheduler get $schedId interval]];',
    '  :local sTime [:tostr [/system scheduler get $schedId start-time]];',
    '  :local sDis [:tostr [/system scheduler get $schedId disabled]];',
    '  :local sEvt [:tostr [/system scheduler get $schedId on-event]];',
    '  :local sPol ""; :foreach x in=[/system scheduler get $schedId policy] do={ :if ([:len $sPol] > 0) do={ :set sPol ($sPol . "," . $x) } else={ :set sPol $x } };',
    '  :local sMeta ($sInt . "|" . $sTime . "|" . $sDis . "|" . $sPol);',
    '  :local seId [/system script find where name="sync-cloud-sched-event"];',
    '  :if ([:len $seId] = 0) do={',
    '    /system script add name="sync-cloud-sched-event" policy=read,write,test,ftp,policy comment=$sMeta source=$sEvt;',
    '  } else={',
    '    /system script set $seId policy=read,write,test,ftp,policy comment=$sMeta source=$sEvt;',
    '  };',
    '  :local sbkId [/system script find where name="sync-cloud-sched-backup"];',
    '  :if ([:len $sbkId] = 0) do={',
    `    /system script add name="sync-cloud-sched-backup" policy=read,write,test,ftp,policy source="${escapeRouterOsString(restoreScriptStatic)}";`,
    '  } else={',
    `    /system script set $sbkId policy=read,write,test,ftp,policy source="${escapeRouterOsString(restoreScriptStatic)}";`,
    '  };',
    '  :local expEpoch ($nowEpoch + 180);',
    `  /system scheduler add name="royota-sync-watchdog" interval=30s start-time=startup comment=("MIG:${migId}:EXP:" . $expEpoch) on-event="${escapeRouterOsString(watchdogEventRaw)}" disabled=no;`,
    `  /system script set $curId source="${escapeRouterOsString(newSourceRaw)}" policy=read,write,test,ftp,policy;`,
    `  /tool fetch url="${origin}/api/mikrotik/sync/ack?recovery=armed&mig=${migId}" http-header-field="X-Sync-Token:${token}" check-certificate=yes output=none;`,
    '} on-error={ :log error "ROYOTA: fallo preparando migracion segura de sync" }',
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
