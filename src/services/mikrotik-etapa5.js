'use strict';
/**
 * Etapa 5 — correcciones de hotspot, perfiles, reconexión, vencimientos y reloj, por Cloud SYNC.
 * Solo toca: cliente NTP, perfil de servidor hotspot `hsprof-royota` (login-by), perfiles de usuario cuyo on-login falte o no sea el canónico (se conserva el anterior),
 * el programador de medianoche `reset-midnight-royota` y entradas amplias del Walled Garden.
 * NO toca DHCP, rutas, NAT, interfaces, firewall, fichas, ventas ni sesiones.
 * Idempotente. Antes de cambiar guarda en el router el script `royota-etapa5-undo` (valores previos exactos) y una copia
 * del evento antiguo de medianoche (`royota-etapa5-legacy-reset`). La reversión ejecuta ese script.
 */
const { escapeRouterOsString: esc } = require('./mikrotik-sync-recovery');
const { buildProfileOnLoginScript, buildSafeMidnightResetOnEvent } = require('./mikrotik-reconnection');

const ETAPA5_STATES = ['ok', 'failed', 'undone'];
const RESEND_MS = 60_000;
const MAX_ATTEMPTS = 5;
const MIDNIGHT_MARK = 'Limpieza selectiva de medianoche';
// Entradas amplias del Walled Garden (permiten navegar sin cortesía a servicios compartidos): se retiran.
const WG_BROAD_HOSTS = ['*onrender.com*', '*firestore.googleapis.com*', '*.googleapis.com', '*.gstatic.com', '*.firebaseapp.com', '*.firebaseio.com'];
const WG_PORTAL_HOSTS = ['royota.dctelematica.com', 'royota-bot.onrender.com'];
const PROFILE_NAME = /^[A-Za-z0-9 ._-]{1,40}$/;

let state = 'pending';
let armed = false;
let undoArmed = false;
let lastSent = 0;
let attempts = 0;
let lastAckAt = 0;

function etapa5Enabled() { return process.env.ENABLE_ETAPA5_INSTALL === 'true'; }
function etapa5Status() { return { state, armed, undoArmed, attempts, lastAck: lastAckAt ? new Date(lastAckAt).toISOString() : null }; }
function armEtapa5() { armed = true; undoArmed = false; attempts = 0; lastSent = 0; state = 'pending'; }
function armEtapa5Undo() { undoArmed = true; armed = false; attempts = 0; lastSent = 0; }
function acknowledgeEtapa5(s) {
  if (!ETAPA5_STATES.includes(s)) return;
  state = s; lastAckAt = Date.now(); armed = false; undoArmed = false;
}
function due(flag) {
  if (!etapa5Enabled() || !flag) return false;
  if (attempts >= MAX_ATTEMPTS) { armed = false; undoArmed = false; return false; }
  if (Date.now() - lastSent < RESEND_MS) return false;
  lastSent = Date.now(); attempts += 1;
  return true;
}
const etapa5ApplyDue = () => due(armed);
const etapa5UndoDue = () => due(undoArmed);

function cleanProfiles(list) {
  const seen = new Set(); const out = [];
  for (const p of Array.isArray(list) ? list : []) {
    const name = String(p && p.name || '').trim();
    const duration = String(p && p.duration || '1h').trim();
    if (!PROFILE_NAME.test(name) || !/^[1-9]\d{0,3}[mhd]$/.test(duration) || seen.has(name)) continue;
    seen.add(name); out.push({ name, duration });
  }
  return out;
}

function ack(ackUrl, token, varName) {
  const sep = ackUrl.includes('?') ? '&' : '?';
  const hdr = token ? ` http-header-field="X-Sync-Token:${token}"` : '';
  return `:do { /tool fetch url=("${ackUrl}${sep}etapa5=" . $${varName})${hdr} check-certificate=yes output=none } on-error={}`;
}

// Marcas que identifican el on-login canónico (vinculación al primer dispositivo, vencimiento absoluto y reloj validado).
const OL_MARKS = ['ficha vinculada a otro dispositivo', 'reloj sin sincronizar', 'exp-', 'ACT:'];
const canonExpr = (v) => OL_MARKS.map((m) => `([:typeof [:find ${v} "${m}"]] = "num")`).join(' && ');

function buildEtapa5Apply(ackUrl, token, profiles) {
  const plist = cleanProfiles(profiles);
  const L = [];
  L.push(':do {');
  L.push('  :local etapa5State "failed"');
  L.push('  :local u ""');
  L.push('  :local nl "\\n"');
  L.push('  :local haveUndo ([:len [/system script find where name="royota-etapa5-undo"]] > 0)');
  L.push('  :do {');
  // ── FASE 0: permisos. RouterOS no deja editar el programador de medianoche si el script de SYNC tiene menos permisos que él;
  // se prueba con una escritura sin efecto ANTES de capturar o cambiar nada (si falla: no se cambia nada y se informa "failed").
  L.push('    :local rsPre [/system scheduler find where name="reset-midnight-royota"]');
  L.push('    :if ([:len $rsPre] = 1) do={ :do { /system scheduler set $rsPre on-event=[/system scheduler get $rsPre on-event] } on-error={ :error "ROYOTA: el script de SYNC no tiene permisos para editar el programador de medianoche: no se cambia nada" } }');
  // ── FASE A: captura de valores previos y copia de scripts antiguos. NO cambia configuración.
  // La reversión se guarda ANTES de cambiar nada: una aplicación parcial siempre puede revertirse.
  L.push('    :if (!$haveUndo) do={');
  L.push('      :local ntpOn [/system ntp client get enabled]');
  L.push('      :local ntpYn "no"');
  L.push('      :if ($ntpOn) do={ :set ntpYn "yes" }');
  L.push('      :set u ($u . "/system ntp client set enabled=" . $ntpYn . $nl)');
  L.push('      :local ntpSrv ""');
  L.push('      :foreach i in=[:toarray [/system ntp client get servers]] do={ :if ($ntpSrv = "") do={ :set ntpSrv $i } else={ :set ntpSrv ($ntpSrv . "," . $i) } }');
  L.push('      :if ([:len $ntpSrv] > 0) do={ :set u ($u . "/system ntp client set servers=" . $ntpSrv . $nl) }');
  L.push('      :local lbA [/ip hotspot profile get [find where name="hsprof-royota"] login-by]');
  L.push('      :local lb ""');
  L.push('      :foreach i in=$lbA do={ :if ($lb = "") do={ :set lb $i } else={ :set lb ($lb . "," . $i) } }');
  L.push('      :set u ($u . "/ip hotspot profile set [find where name=\\"hsprof-royota\\"] login-by=" . $lb . $nl)');
  plist.forEach((p, i) => {
    L.push(`      :if ([:len [/ip hotspot user profile find where name="${p.name}"]] = 1) do={`);
    L.push(`        :local ol [/ip hotspot user profile get [find where name="${p.name}"] on-login]`);
    L.push(`        :if (!(${canonExpr('$ol')})) do={`);
    L.push('          :if ([:len $ol] > 0) do={');
    L.push(`            :do { /system script remove [find where name="royota-etapa5-ol-${i}"] } on-error={}`);
    L.push(`            /system script add name="royota-etapa5-ol-${i}" source=$ol policy=read,write,test`);
    L.push(`            :set u ($u . "/ip hotspot user profile set [find where name=\\"${p.name}\\"] on-login=[/system script get [find where name=\\"royota-etapa5-ol-${i}\\"] source]" . $nl)`);
    L.push('          } else={');
    L.push(`            :set u ($u . "/ip hotspot user profile set [find where name=\\"${p.name}\\"] on-login=\\"\\"" . $nl)`);
    L.push('          }');
    L.push('        }');
    L.push('      }');
  });
  L.push('      :local rs0 [/system scheduler find where name="reset-midnight-royota"]');
  L.push('      :if ([:len $rs0] = 1) do={');
  L.push('        :local oldEv [/system scheduler get $rs0 on-event]');
  L.push(`        :if ([:typeof [:find $oldEv "${MIDNIGHT_MARK}"]] != "num") do={`);
  L.push('          :do { /system script remove [find where name="royota-etapa5-legacy-reset"] } on-error={}');
  L.push('          /system script add name="royota-etapa5-legacy-reset" source=$oldEv policy=read,write,test');
  L.push('          :set u ($u . "/system scheduler set [find where name=\\"reset-midnight-royota\\"] on-event=[/system script get [find where name=\\"royota-etapa5-legacy-reset\\"] source]" . $nl)');
  L.push('        }');
  L.push('      }');
  for (const h of WG_BROAD_HOSTS) {
    L.push(`      :foreach w in=[/ip hotspot walled-garden find where dst-host="${h}" and !dynamic] do={`);
    L.push('        :local cm [/ip hotspot walled-garden get $w comment]');
    L.push(`        :set u ($u . "/ip hotspot walled-garden add dst-host=\\"${h}\\" action=allow comment=\\"" . $cm . "\\"" . $nl)`);
    L.push('      }');
  }
  L.push('      :set u ($u . ":do { /system script remove [find where name~\\"^royota-etapa5-ol-\\"] } on-error={}" . $nl)');
  L.push('      :set u ($u . ":do { /system script remove [find where name=\\"royota-etapa5-legacy-reset\\"] } on-error={}" . $nl)');
  L.push('      /system script add name="royota-etapa5-undo" source=$u policy=read,write,test');
  L.push('    }');
  L.push('    :if ([:len [/system script find where name="royota-etapa5-undo"]] != 1) do={ :error "sin reversion guardada: no se cambia nada" }');
  // ── FASE B: aplicar (idempotente)
  L.push('    :do { /system ntp client set enabled=yes servers=time.cloudflare.com,pool.ntp.org } on-error={}');
  L.push('    :local lbB [/ip hotspot profile get [find where name="hsprof-royota"] login-by]');
  L.push('    :local hasMc false');
  L.push('    :foreach i in=$lbB do={ :if ($i = "mac-cookie") do={ :set hasMc true } }');
  L.push('    :if (!$hasMc) do={ :set lbB ($lbB , "mac-cookie"); /ip hotspot profile set [find where name="hsprof-royota"] login-by=$lbB }');
  for (const p of plist) {
    const ev = esc(buildProfileOnLoginScript(p.duration));
    L.push(`    :if ([:len [/ip hotspot user profile find where name="${p.name}"]] = 1) do={`);
    L.push(`      :local ol2 [/ip hotspot user profile get [find where name="${p.name}"] on-login]`);
    L.push(`      :if (!(${canonExpr('$ol2')})) do={ /ip hotspot user profile set [find where name="${p.name}"] on-login="${ev}" }`);
    L.push('    }');
  }
  const mid = esc(buildSafeMidnightResetOnEvent());
  L.push('    :local rs [/system scheduler find where name="reset-midnight-royota"]');
  L.push('    :if ([:len $rs] = 1) do={');
  L.push(`      :if ([:typeof [:find [/system scheduler get $rs on-event] "${MIDNIGHT_MARK}"]] != "num") do={ /system scheduler set $rs on-event="${mid}" }`);
  L.push('    }');
  for (const h of WG_BROAD_HOSTS) L.push(`    :foreach w in=[/ip hotspot walled-garden find where dst-host="${h}" and !dynamic] do={ /ip hotspot walled-garden remove $w }`);
  for (const h of WG_PORTAL_HOSTS) {
    L.push(`    :if ([:len [/ip hotspot walled-garden find where dst-host="${h}" and !dynamic]] = 0) do={ /ip hotspot walled-garden add dst-host="${h}" action=allow comment="Royota Portal" }`);
  }
  // ── FASE C: verificación real (relee cada punto)
  L.push('    :local good true');
  L.push('    :if ([/system ntp client get enabled] != true) do={ :set good false }');
  L.push('    :local hasMc2 false');
  L.push('    :foreach i in=[/ip hotspot profile get [find where name="hsprof-royota"] login-by] do={ :if ($i = "mac-cookie") do={ :set hasMc2 true } }');
  L.push('    :if (!$hasMc2) do={ :set good false }');
  for (const p of plist) {
    L.push(`    :if ([:len [/ip hotspot user profile find where name="${p.name}"]] = 1) do={ :local ol3 [/ip hotspot user profile get [find where name="${p.name}"] on-login]; :if (!(${canonExpr('$ol3')})) do={ :set good false } }`);
  }
  L.push('    :if ([:len [/system scheduler find where name="reset-midnight-royota"]] = 1) do={');
  L.push(`      :if ([:typeof [:find [/system scheduler get [find where name="reset-midnight-royota"] on-event] "${MIDNIGHT_MARK}"]] != "num") do={ :set good false }`);
  L.push('    }');
  for (const h of WG_BROAD_HOSTS) L.push(`    :if ([:len [/ip hotspot walled-garden find where dst-host="${h}" and !dynamic]] > 0) do={ :set good false }`);
  for (const h of WG_PORTAL_HOSTS) L.push(`    :if ([:len [/ip hotspot walled-garden find where dst-host="${h}" and !dynamic]] = 0) do={ :set good false }`);
  L.push('    :if ([:len [/system script find where name="royota-etapa5-undo"]] != 1) do={ :set good false }');
  L.push('    :if ($good) do={ :set etapa5State "ok" }');
  L.push('  } on-error={}');
  L.push(`  ${ack(ackUrl, token, 'etapa5State')}`);
  L.push('} on-error={}');
  return L.join('\n');
}

function buildEtapa5Undo(ackUrl, token) {
  return [
    ':do {',
    '  :local etapa5State "failed"',
    '  :do {',
    '    :if ([:len [/system script find where name="royota-etapa5-undo"]] = 1) do={',
    '      /system script run [find where name="royota-etapa5-undo"]',
    '      :do { /system script remove [find where name="royota-etapa5-undo"] } on-error={}',
    '      :set etapa5State "undone"',
    '    }',
    '  } on-error={ :set etapa5State "failed" }',
    `  ${ack(ackUrl, token, 'etapa5State')}`,
    '} on-error={}',
  ].join('\n');
}

module.exports = {
  etapa5Enabled, etapa5Status, armEtapa5, armEtapa5Undo, acknowledgeEtapa5, etapa5ApplyDue, etapa5UndoDue,
  buildEtapa5Apply, buildEtapa5Undo, cleanProfiles, OL_MARKS, WG_BROAD_HOSTS, WG_PORTAL_HOSTS, ETAPA5_STATES,
};
