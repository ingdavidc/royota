/**
 * src/services/mikrotik-reconnection.js
 * ─────────────────────────────────────────────────────────────
 * Generadores RouterOS v7 para:
 * - Vencimiento absoluto unificado: min(primera_activacion + duracion, 00:00:00 America/Bogota)
 * - Registro persistente de primera activación y vencimiento (`ACT:<fecha>@<hora> EXP:<epoch>`)
 * - Creación atómica de scheduler `exp-<user>` ANTES de marcar `ACT:` (nunca queda sin expiración)
 * - Validación de reloj NTP (`year >= 2026`) antes de limpiezas destructivas
 * - Recuperación de vencimientos intradía y de medianoche perdidos tras reinicio
 * - Vinculación estricta a primer dispositivo (maneja MAC vacía o `00:00:00:00:00:00`)
 */
'use strict';

function parseDurationSeconds(durationStr) {
  const m = /^([1-9]\d{0,3})([mhd])$/.exec(String(durationStr || '1h').trim());
  if (!m) return 3600;
  const val = parseInt(m[1], 10);
  if (m[2] === 'm') return val * 60;
  if (m[2] === 'h') return val * 3600;
  return val * 86400;
}

function buildProfileOnLoginScript(durationStr) {
  const durSec = parseDurationSeconds(durationStr);
  return (
    `:local uid [/ip hotspot user find where name=$user]; ` +
    `:if ([:len $uid] > 0) do={ ` +
    `:local curMac ""; :do { :set curMac [/ip hotspot user get $uid mac-address] } on-error={}; ` +
    `:local hasMac ([:len $curMac] > 0 && $curMac != "00:00:00:00:00:00"); ` +
    `:if ($hasMac && [:len $"mac-address"] > 0 && $curMac != $"mac-address") do={ ` +
    `:do { /ip hotspot active remove [find where user=$user and mac-address=$"mac-address"] } on-error={}; ` +
    `:error "ROYOTA: ficha vinculada a otro dispositivo"; ` +
    `}; ` +
    `:local curCmt ""; :do { :set curCmt [/ip hotspot user get $uid comment] } on-error={}; ` +
    `:local expName ("exp-" . $user); ` +
    `:local alreadyInit (([:typeof [:find $curCmt "ACT:"]] = "num") || ([:len [/system scheduler find where name=$expName]] > 0)); ` +
    `:if (!$alreadyInit) do={ ` +
    `:local nowTime [/system clock get time]; :local nowDate [/system clock get date]; ` +
    `:local nowYear [:tonum [:pick $nowDate 0 4]]; :if ($nowYear < 2026) do={ :error "ROYOTA: reloj sin sincronizar" }; ` +
    `:local secOfDay (([:tonum [:pick $nowTime 0 2]] * 3600) + ([:tonum [:pick $nowTime 3 5]] * 60) + [:tonum [:pick $nowTime 6 8]]); ` +
    `:local remMid (86400 - $secOfDay); :local effSec ${durSec}; :if ($effSec > $remMid) do={ :set effSec $remMid }; ` +
    `:local nowEpoch ([:tonsec [:timestamp]] / 1000000000); ` +
    `:local expEpoch ($nowEpoch + $effSec); ` +
    `:local expTot ($secOfDay + $effSec); ` +
    `:if ($expTot < 86400) do={ ` +
    `:local hh ($expTot / 3600); :local mm (($expTot % 3600) / 60); :local ss ($expTot % 60); ` +
    `:local hStr [:tostr $hh]; :if ($hh < 10) do={ :set hStr ("0" . $hStr) }; ` +
    `:local mStr [:tostr $mm]; :if ($mm < 10) do={ :set mStr ("0" . $mStr) }; ` +
    `:local sStr [:tostr $ss]; :if ($ss < 10) do={ :set sStr ("0" . $sStr) }; ` +
    `:local expTime ($hStr . ":" . $mStr . ":" . $sStr); ` +
    `:local expEv (":do { /ip hotspot active remove [find user=\\"" . $user . "\\"] } on-error={}; :do { /ip hotspot cookie remove [find user=\\"" . $user . "\\"] } on-error={}; :do { /ip hotspot user remove [find name=\\"" . $user . "\\"] } on-error={}; :do { /system scheduler remove [find name=\\"" . $expName . "\\"] } on-error={}"); ` +
    `:do { /system scheduler add name=$expName start-date=$nowDate start-time=$expTime interval=1d on-event=$expEv disabled=no } on-error={ :do { /ip hotspot active remove [find where user=$user] } on-error={}; :error "ROYOTA: fallo creando exp scheduler" }; ` +
    `}; ` +
    `:if (!$hasMac && [:len $"mac-address"] > 0 && $"mac-address" != "00:00:00:00:00:00") do={ :do { /ip hotspot user set $uid mac-address=$"mac-address" } on-error={} }; ` +
    `:do { /ip hotspot user set $uid comment=("ACT:" . $nowDate . "@" . $nowTime . " EXP:" . $expEpoch . " " . $curCmt) } on-error={}; ` +
    `}; ` +
    `}`
  );
}

/**
 * Limpieza selectiva de medianoche (00:00:00 America/Bogota):
 * - Valida reloj NTP (year >= 2026) antes de eliminar.
 * - Elimina todas las fichas iniciadas (uptime>0s OR comment~"ACT:") y sus programadores exp-*.
 * - CONSERVA todas las fichas nunca activadas (uptime=0s y sin ACT:), incluyendo WA- y Wompi/caseta.
 */
function buildSafeMidnightResetOnEvent() {
  return (
    ':local nowDate [/system clock get date]; ' +
    ':local nowYear [:tonum [:pick $nowDate 0 4]]; ' +
    ':local nowEpoch ([:tonsec [:timestamp]] / 1000000000); ' +
    ':local ntpEnabled false; :local ntpStat ""; ' +
    ':do { :set ntpEnabled [/system ntp client get enabled]; :set ntpStat [:tostr [/system ntp client get status]] } on-error={}; ' +
    ':local clockValid ($nowYear >= 2026 && $nowEpoch >= 1767225600 && (!$ntpEnabled || $ntpStat = "synchronized")); ' +
    ':if (!$clockValid) do={ :log warning "ROYOTA: reloj sin sincronizar; limpieza de medianoche omitida" } else={ ' +
    ':do { /ip hotspot active remove [find] } on-error={}; ' +
    ':do { /ip hotspot cookie remove [find] } on-error={}; ' +
    ':do { /ip hotspot user remove [find where uptime>0s] } on-error={}; ' +
    ':do { /ip hotspot user remove [find where comment~"ACT:"] } on-error={}; ' +
    ':do { /ip hotspot user remove [find where comment~"Cortesia"] } on-error={}; ' +
    ':do { /ip hotspot user remove [find where profile="perfil-trial-2m"] } on-error={}; ' +
    ':do { /ip hotspot user remove [find where comment~"PAYPOOL" and uptime>0s] } on-error={}; ' +
    ':do { /system scheduler remove [find where name~"^exp-"] } on-error={}; ' +
    ':log info "ROYOTA: Limpieza selectiva de medianoche completada (fichas sin uso preservadas)."; ' +
    '}'
  );
}

/**
 * Recuperación de vencimientos (medianoche e intradía) tras reinicio o apagón:
 * - No depende de espera fija (:delay 15s); valida que el reloj NTP tenga año >= 2026.
 * - Verifica tanto fecha distinta de hoy como `EXP:<epoch> <= nowEpoch` para capturar
 *   vencimientos intradía perdidos durante un apagón.
 */
function buildStartupMidnightRecoveryOnEvent() {
  return (
    ':local today [/system clock get date]; ' +
    ':local nowYear [:tonum [:pick $today 0 4]]; ' +
    ':local nowEpoch ([:tonsec [:timestamp]] / 1000000000); ' +
    ':local ntpEnabled false; :local ntpStat ""; ' +
    ':do { :set ntpEnabled [/system ntp client get enabled]; :set ntpStat [:tostr [/system ntp client get status]] } on-error={}; ' +
    ':local clockValid ($nowYear >= 2026 && $nowEpoch >= 1767225600 && (!$ntpEnabled || $ntpStat = "synchronized")); ' +
    ':if (!$clockValid) do={ :log warning "ROYOTA: esperando NTP para verificar vencimientos" } else={ ' +
    ':local actPrefix ("ACT:" . $today); ' +
    ':foreach u in=[/ip hotspot user find where comment~"ACT:"] do={ ' +
    ':local cmt [/ip hotspot user get $u comment]; ' +
    ':local diffDay ([:typeof [:find $cmt $actPrefix]] != "num"); ' +
    ':local expPos [:find $cmt "EXP:"]; ' +
    ':local expPassed false; ' +
    ':if ([:typeof $expPos] = "num") do={ ' +
    ':local rest [:pick $cmt ($expPos + 4) [:len $cmt]]; ' +
    ':local sp [:find $rest " "]; ' +
    ':local expStr $rest; ' +
    ':if ([:typeof $sp] = "num") do={ :set expStr [:pick $rest 0 $sp] }; ' +
    ':local expEpoch [:tonum $expStr]; ' +
    ':if ([:typeof $expEpoch] = "num" && $nowEpoch >= $expEpoch) do={ :set expPassed true }; ' +
    '}; ' +
    ':if ($diffDay || $expPassed) do={ ' +
    ':local uname [/ip hotspot user get $u name]; ' +
    ':do { /ip hotspot active remove [find where user=$uname] } on-error={}; ' +
    ':do { /ip hotspot cookie remove [find where user=$uname] } on-error={}; ' +
    ':do { /system scheduler remove [find where name=("exp-" . $uname)] } on-error={}; ' +
    ':do { /ip hotspot user remove $u } on-error={}; ' +
    '} ' +
    '}; ' +
    ':log info "ROYOTA: Verificacion de vencimientos intradia y medianoche completada."; ' +
    '}'
  );
}

function buildNtpAndTimezoneLines() {
  return [
    ':do { /system clock set time-zone-name="America/Bogota" } on-error={}',
    ':do { /system ntp client set enabled=yes servers=time.cloudflare.com,pool.ntp.org } on-error={}',
  ];
}

module.exports = {
  parseDurationSeconds,
  buildProfileOnLoginScript,
  buildSafeMidnightResetOnEvent,
  buildStartupMidnightRecoveryOnEvent,
  buildNtpAndTimezoneLines,
};
