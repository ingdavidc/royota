'use strict';
/**
 * Salud del router por Cloud SYNC.
 *
 * 1) Reporte de memoria (SOLO LECTURA): cada 15 min el router informa espacio libre de la flash, archivos grandes,
 *    reglas de filtro y errores "could not save" del registro. No cambia nada en el router.
 * 2) Dispositivos autorizados: un ip-binding "bypassed" evita el PIN, pero la regla "BLOQUEO HERMETICO"
 *    (forward, hotspot=!auth) corta su tráfico. Por cada binding bypassed con MAC se asegura UNA regla
 *    "ROYOTA exento <MAC>" que acepta solo hacia la lista WAN (no abre la red admin ni el tráfico entre clientes).
 *    Idempotente por comentario exacto (sin "disabled=no", para no repetir la duplicación de las reglas v1),
 *    con tope de 60 reglas y limpieza de las que ya no tienen binding. ENABLE_EXEMPT_FIREWALL=false las retira.
 */

const STORAGE_EVERY_MS = 15 * 60_000;
const EXEMPT_EVERY_MS = 10 * 60_000;
const MAX_EXEMPT = 60;
const EXEMPT_PREFIX = 'ROYOTA exento ';

const EXEMPT_FORCED_GAP_MS = 30 * 1000;
const BINDINGS_FORCED_GAP_MS = 60 * 1000;
let lastStorageAt = 0;
let lastExemptAt = 0;

const exemptEnabled = () => String(process.env.ENABLE_EXEMPT_FIREWALL || 'true').toLowerCase() !== 'false';

function storageReportDue(now = Date.now()) {
  if (now - lastStorageAt < STORAGE_EVERY_MS) return false;
  lastStorageAt = now;
  return true;
}

// Tras entregar bindings se fuerza, pero como máximo cada 30 s: si una entrega se repite (p. ej. sin ACK),
// no se reenvía el script en cada SYNC. Un forzado que cae dentro de la ventana queda pendiente y sale después.
let pendingExemptForce = false;
function exemptDue(force = false, now = Date.now()) {
  if (force) pendingExemptForce = true;
  const gap = pendingExemptForce ? EXEMPT_FORCED_GAP_MS : EXEMPT_EVERY_MS;
  if (now - lastExemptAt < gap) return false;
  lastExemptAt = now;
  pendingExemptForce = false;
  return true;
}

// La lista de dispositivos va con cada reporte de memoria y, tras entregar bindings, como máximo una vez por minuto.
let lastBindingsAt = 0;
let pendingBindings = false;
function bindingsReportDue(touched = false, storageDue = false, now = Date.now()) {
  if (touched) pendingBindings = true;
  if (!storageDue && !(pendingBindings && now - lastBindingsAt >= BINDINGS_FORCED_GAP_MS)) return false;
  lastBindingsAt = now;
  pendingBindings = false;
  return true;
}

function assertSafe(apiBase, token) {
  if (!/^https:\/\/[A-Za-z0-9.-]+(:\d{2,5})?$/.test(String(apiBase || ''))) throw new Error('URL base inválida');
  if (!/^[A-Za-z0-9._~+/=-]{8,256}$/.test(String(token || ''))) throw new Error('Token inválido');
}

// Deja solo caracteres seguros para una URL (RouterOS no tiene urlencode).
const KEEP_FN = ':local royKeep do={ :local o ""; :for k from=0 to=([:len $s] - 1) do={ :local ch [:pick $s $k]; :if ($ch ~ $re) do={ :set o ($o . $ch) } }; :return $o };';

/** RSC de solo lectura que informa el estado de la memoria. */
function buildStorageReport(apiBase, token) {
  assertSafe(apiBase, token);
  return [
    '# ROYOTA reporte de memoria (solo lectura)',
    ':do {',
    `  ${KEEP_FN}`,
    '  :local f -1; :local t -1; :local ws -1; :local fr -1; :local v1 -1; :local bh -1; :local ex -1; :local ib -1; :local hu -1; :local le -1; :local lt ""; :local nf -1; :local sf 0; :local big ""',
    '  :do { :set f [/system resource get free-hdd-space] } on-error={}',
    '  :do { :set t [/system resource get total-hdd-space] } on-error={}',
    '  :do { :set ws [/system resource get write-sect-since-reboot] } on-error={}',
    '  :do { :set nf [:len [/file find]]; :foreach i in=[/file find] do={ :local s [/file get $i size]; :if ([:typeof $s] = "num") do={ :set sf ($sf + $s); :if (($s > 20000) && ([:len $big] < 300)) do={ :set big ($big . [/file get $i name] . ":" . $s . ",") } } } } on-error={}',
    '  :do { :set fr [:len [/ip firewall filter find]] } on-error={}',
    '  :do { :set v1 [:len [/ip firewall filter find where comment~"^ROYOTA checkout drop v1"]] } on-error={}',
    '  :do { :set bh [:len [/ip firewall filter find where comment="BLOQUEO HERMETICO"]] } on-error={}',
    `  :do { :set ex [:len [/ip firewall filter find where comment~"^${EXEMPT_PREFIX}"]] } on-error={}`,
    '  :do { :set ib [:len [/ip hotspot ip-binding find where type="bypassed"]] } on-error={}',
    '  :do { :set hu [:len [/ip hotspot user find]] } on-error={}',
    '  :do { :local ids [/log find where message~"could not save"]; :set le [:len $ids]; :if ($le > 0) do={ :set lt [$royKeep s=[/log get [:pick $ids ($le - 1)] time] re="[0-9]"] } } on-error={}',
    '  :set big [$royKeep s=$big re="[A-Za-z0-9._/:,-]"]',
    `  /tool fetch url=("${apiBase}/api/mikrotik/sync/storage?f=" . $f . "&t=" . $t . "&ws=" . $ws . "&nf=" . $nf . "&sf=" . $sf . "&fr=" . $fr . "&v1=" . $v1 . "&bh=" . $bh . "&ex=" . $ex . "&ib=" . $ib . "&hu=" . $hu . "&le=" . $le . "&lt=" . $lt . "&big=" . $big) http-header-field="X-Sync-Token:${token}" check-certificate=yes output=none`,
    '} on-error={}',
  ].join('\n') + '\n';
}

const num = (v) => {
  const s = String(v ?? '').trim();
  if (!/^-?\d{1,15}$/.test(s)) return null;
  const n = Number(s);
  return n < 0 ? null : n;
};

/** Valida el reporte; solo números y texto saneado. */
function parseStorageReport(q = {}) {
  const out = {};
  for (const k of ['f', 't', 'ws', 'nf', 'sf', 'fr', 'v1', 'bh', 'ex', 'ib', 'hu', 'le']) out[k] = num(q[k]);
  if (out.f === null && out.t === null) throw new Error('reporte vacío');
  out.lt = String(q.lt || '').replace(/[^0-9]/g, '').slice(0, 14);
  out.big = String(q.big || '').replace(/[^A-Za-z0-9._/:,-]/g, '').slice(0, 300);
  return {
    free_hdd: out.f, total_hdd: out.t, write_sect_since_reboot: out.ws,
    files: out.nf, files_bytes: out.sf, big_files: out.big,
    filter_rules: out.fr, v1_rules: out.v1, hermetic_rule: out.bh, exempt_rules: out.ex,
    bypassed_bindings: out.ib, hotspot_users: out.hu,
    save_errors_in_log: out.le, last_save_error: out.lt,
  };
}

/** RSC de solo lectura que envía la lista de ip-binding del router (una línea por binding: mac|ip|tipo|deshab.|nombre). */
function buildBindingsReport(apiBase, token) {
  assertSafe(apiBase, token);
  return [
    '# ROYOTA lista de dispositivos autorizados (solo lectura)',
    ':do {',
    '  :local d "v1\\n"',
    '  :foreach b in=[/ip hotspot ip-binding find] do={',
    '    :if ([:len $d] < 12000) do={',
    '      :local m ""; :do { :set m [/ip hotspot ip-binding get $b mac-address] } on-error={}',
    '      :local a ""; :do { :set a [/ip hotspot ip-binding get $b address] } on-error={}',
    '      :local t ""; :do { :set t [/ip hotspot ip-binding get $b type] } on-error={}',
    '      :local x ""; :do { :set x [/ip hotspot ip-binding get $b disabled] } on-error={}',
    '      :local c ""; :do { :set c [/ip hotspot ip-binding get $b comment] } on-error={}',
    '      :set d ($d . $m . "|" . $a . "|" . $t . "|" . $x . "|" . $c . "\\n")',
    '    }',
    '  }',
    `  /tool fetch url="${apiBase}/api/mikrotik/sync/bindings-report" http-method=post http-header-field="Content-Type:text/plain,X-Sync-Token:${token}" http-data=$d check-certificate=yes output=none`,
    '} on-error={}',
  ].join('\n') + '\n';
}

/** Valida la lista recibida; descarta líneas inválidas. Máximo 200. */
function parseBindingsReport(body) {
  const lines = String(body || '').split(/\r?\n/);
  if (lines[0].trim() !== 'v1') throw new Error('formato desconocido');
  const items = [];
  for (const raw of lines.slice(1)) {
    if (!raw.trim() || items.length >= 200) continue;
    const parts = raw.split('|');
    if (parts.length < 5) continue;
    const mac = parts[0].trim().toUpperCase();
    const address = parts[1].trim();
    const type = parts[2].trim().toLowerCase() || 'regular';
    const disabled = ['true', 'yes'].includes(parts[3].trim().toLowerCase());
    const comment = parts.slice(4).join('|').replace(/[\x00-\x1f\x7f<>]/g, '').trim().slice(0, 64);
    if (mac && !/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac)) continue;
    if (address && !/^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/.test(address)) continue;
    if (!mac && !address) continue;
    if (!['regular', 'bypassed', 'blocked'].includes(type)) continue;
    items.push({ mac, address, type, disabled, comment });
  }
  return items;
}

/** RSC que asegura (o retira, si está deshabilitado) las reglas de navegación de los dispositivos autorizados. */
function buildExemptRules(enabled = exemptEnabled()) {
  if (!enabled) {
    return `# ROYOTA exentos deshabilitado\n:do { /ip firewall filter remove [find where comment~"^${EXEMPT_PREFIX}"] } on-error={}\n`;
  }
  return [
    '# ROYOTA dispositivos autorizados: salida a internet',
    ':do {',
    '  :if ([:len [/interface find where name="bridge-hotspot"]] != 1) do={ :error "sin bridge-hotspot" }',
    '  :if ([:len [/interface list find where name="WAN"]] != 1) do={ :error "sin lista WAN" }',
    '  /ip firewall filter',
    '  :local first [:pick [find where chain="forward" and dynamic=no] 0]',
    '  :foreach b in=[/ip hotspot ip-binding find where type="bypassed" and disabled=no] do={',
    '    :local mac [/ip hotspot ip-binding get $b mac-address]',
    '    :if ([:len $mac] = 17) do={',
    `      :local c ("${EXEMPT_PREFIX}" . $mac)`,
    `      :if (([:len [find where comment=$c]] = 0) && ([:len [find where comment~"^${EXEMPT_PREFIX}"]] < ${MAX_EXEMPT})) do={`,
    '        :if ([:len [:tostr $first]] > 0) do={',
    '          add chain=forward action=accept in-interface=bridge-hotspot out-interface-list=WAN src-mac-address=$mac comment=$c place-before=$first',
    '        } else={',
    '          add chain=forward action=accept in-interface=bridge-hotspot out-interface-list=WAN src-mac-address=$mac comment=$c',
    '        }',
    '      }',
    '    }',
    '  }',
    `  :foreach r in=[find where comment~"^${EXEMPT_PREFIX}"] do={`,
    `    :local mac [:pick [get $r comment] ${EXEMPT_PREFIX.length} ${EXEMPT_PREFIX.length + 17}]`,
    '    :if ([:len [/ip hotspot ip-binding find where mac-address=$mac and type="bypassed" and disabled=no]] = 0) do={ remove $r }',
    '  }',
    '} on-error={}',
  ].join('\n') + '\n';
}

module.exports = {
  storageReportDue, exemptDue, bindingsReportDue, exemptEnabled, buildStorageReport, parseStorageReport, buildExemptRules,
  buildBindingsReport, parseBindingsReport,
  EXEMPT_PREFIX, MAX_EXEMPT,
  _reset: () => { lastStorageAt = 0; lastExemptAt = 0; pendingExemptForce = false; lastBindingsAt = 0; pendingBindings = false; },
};
