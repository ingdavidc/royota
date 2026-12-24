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

// Tras un reinicio del router el reporte sale en el siguiente SYNC, sin esperar los 15 min.
function forceStorageReport() { lastStorageAt = 0; }
// Al terminar la limpieza del disco: reglas de los equipos autorizados y reportes en el mismo SYNC.
function forceAfterCleanup() { lastStorageAt = 0; lastExemptAt = 0; }

function storageReportDue(now = Date.now()) {
  if (now - lastStorageAt < STORAGE_EVERY_MS) return false;
  lastStorageAt = now;
  return true;
}

// El detalle del disco cambia poco: al arrancar el servidor y luego cada 6 h.
const DISK_EVERY_MS = 6 * 60 * 60_000;
let lastDiskAt = 0;
function diskReportDue(now = Date.now()) {
  if (now - lastDiskAt < DISK_EVERY_MS) return false;
  lastDiskAt = now;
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

/**
 * RSC de solo lectura: estado de conexión de cada MAC autorizada (ARP, préstamo DHCP, host del hotspot y su regla de salida),
 * datos del DHCP y del hotspot y, para encontrar una MAC mal escrita, hasta 20 equipos conectados del mismo fabricante (OUI)
 * que no están autorizados. El ARP y el préstamo duran horas después de que un equipo se va: por eso se envían también
 * el estado del ARP, la última vez que pidió IP y el tiempo sin tráfico del host.
 */
function buildDevicesReport(apiBase, token) {
  assertSafe(apiBase, token);
  const keepIf = '[A-Za-z0-9._-]';
  const keep = (expr, re) => '[$royKeep s=[:tostr ' + expr + '] re="' + re + '"]';
  return [
    '# ROYOTA estado de conexion de los dispositivos autorizados (solo lectura)',
    ':do {',
    '  ' + KEEP_FN,
    '  :local d "v2\\n"; :local macs ","; :local ouis ","',
    '  :foreach b in=[/ip hotspot ip-binding find] do={',
    '    :local m ""; :do { :set m [/ip hotspot ip-binding get $b mac-address] } on-error={}',
    '    :if (([:len $m] = 17) && ([:typeof [:find $macs ("," . $m . ",")]] = "nil") && ([:len $d] < 9000)) do={',
    '      :set macs ($macs . $m . ",")',
    '      :local o [:pick $m 0 8]; :if ([:typeof [:find $ouis ("," . $o . ",")]] = "nil") do={ :set ouis ($ouis . $o . ",") }',
    '      :local ai ""; :local af ""; :local as ""; :local li ""; :local ls ""; :local ln ""; :local ld ""; :local lv ""; :local hi ""; :local hb ""; :local ha ""; :local hl ""; :local rn 0; :local rp 0',
    '      :do { :foreach x in=[/ip arp find where mac-address=$m] do={ :local s ""; :do { :set s ' + keep('[/ip arp get $x status]', '[a-z-]') + ' } on-error={}; :if (([:len $ai] = 0) || ($s = "reachable")) do={ :set as $s; :set ai [/ip arp get $x address]; :set af ' + keep('[/ip arp get $x interface]', keepIf) + ' } } } on-error={}',
    '      :do { :local x [/ip dhcp-server lease find where mac-address=$m and dynamic=no]; :if ([:len $x] = 0) do={ :set x [/ip dhcp-server lease find where mac-address=$m and status="bound"] }; :if ([:len $x] = 0) do={ :set x [/ip dhcp-server lease find where mac-address=$m] }; :if ([:len $x] > 0) do={ :set x [:pick $x 0]; :set li [/ip dhcp-server lease get $x address]; :set ls ' + keep('[/ip dhcp-server lease get $x status]', '[a-z-]') + '; :set ln ' + keep('[/ip dhcp-server lease get $x host-name]', keepIf) + '; :set ld [/ip dhcp-server lease get $x dynamic]; :set lv ' + keep('[/ip dhcp-server lease get $x last-seen]', '[0-9a-z:]') + ' } } on-error={}',
    '      :do { :foreach x in=[/ip hotspot host find where mac-address=$m] do={ :local by [/ip hotspot host get $x bypassed]; :if (([:len $hi] = 0) || ($by = true)) do={ :set hi [/ip hotspot host get $x address]; :set hb $by; :set ha [/ip hotspot host get $x authorized]; :set hl ""; :do { :set hl ' + keep('[/ip hotspot host get $x idle-time]', '[0-9a-z:]') + ' } on-error={} } } } on-error={}',
    `      :do { :local x [/ip firewall filter find where comment=("${EXEMPT_PREFIX}" . $m)]; :set rn [:len $x]; :if ($rn > 0) do={ :set rp [/ip firewall filter get [:pick $x 0] packets] } } on-error={}`,
    '      :set d ($d . "B|" . $m . "|" . $ai . "|" . $af . "|" . $li . "|" . $ls . "|" . $ln . "|" . $hi . "|" . $hb . "|" . $ha . "|" . $as . "|" . $ld . "|" . $lv . "|" . $hl . "|" . $rn . "|" . $rp . "\\n")',
    '    }',
    '  }',
    '  :local n 0',
    '  :foreach x in=[/ip arp find] do={',
    '    :if ($n < 20) do={',
    '      :local m ""; :do { :set m [/ip arp get $x mac-address] } on-error={}',
    '      :if (([:len $m] = 17) && ([:typeof [:find $ouis ("," . [:pick $m 0 8] . ",")]] != "nil") && ([:typeof [:find $macs ("," . $m . ",")]] = "nil")) do={',
    '        :set n ($n + 1)',
    '        :local ai ""; :local af ""; :local ln ""',
    '        :do { :set ai [/ip arp get $x address]; :set af [$royKeep s=[/ip arp get $x interface] re="' + keepIf + '"] } on-error={}',
    '        :do { :local l [/ip dhcp-server lease find where mac-address=$m]; :if ([:len $l] > 0) do={ :set ln [$royKeep s=[/ip dhcp-server lease get [:pick $l 0] host-name] re="' + keepIf + '"] } } on-error={}',
    '        :set d ($d . "N|" . $m . "|" . $ai . "|" . $af . "|" . $ln . "\\n")',
    '      }',
    '    }',
    '  }',
    '  :do { :foreach s in=[/ip dhcp-server find] do={ :local pn [:tostr [/ip dhcp-server get $s address-pool]]; :local pr ""; :do { :set pr ' + keep('[/ip pool get [:pick [/ip pool find where name=$pn] 0] ranges]', '[0-9.,;/-]') + ' } on-error={}; :set d ($d . "D|" . ' + keep('[/ip dhcp-server get $s name]', keepIf) + ' . "|" . ' + keep('[/ip dhcp-server get $s interface]', keepIf) + ' . "|" . [:tostr [/ip dhcp-server get $s lease-time]] . "|" . $pr . "|" . [/ip dhcp-server get $s disabled] . "\\n") } } on-error={}',
    '  :do { :foreach s in=[/ip hotspot find] do={ :set d ($d . "H|" . ' + keep('[/ip hotspot get $s name]', keepIf) + ' . "|" . ' + keep('[/ip hotspot get $s interface]', keepIf) + ' . "|" . ' + keep('[/ip hotspot get $s address-pool]', keepIf) + ' . "|" . [:tostr [/ip hotspot get $s addresses-per-mac]] . "|" . [:tostr [/ip hotspot get $s idle-timeout]] . "|" . [:tostr [/ip hotspot get $s keepalive-timeout]] . "\\n") } } on-error={}',
    '  :do { :local k 0; :foreach x in=[/ip dhcp-server lease find where dynamic=no] do={ :if ($k < 40) do={ :set k ($k + 1); :set d ($d . "K|" . [/ip dhcp-server lease get $x mac-address] . "|" . [/ip dhcp-server lease get $x address] . "|" . ' + keep('[/ip dhcp-server lease get $x status]', '[a-z-]') + ' . "|" . [/ip dhcp-server lease get $x disabled] . "\\n") } } } on-error={}',
    '  /tool fetch url="' + apiBase + '/api/mikrotik/sync/devices-report" http-method=post http-header-field="Content-Type:text/plain,X-Sync-Token:' + token + '" http-data=$d check-certificate=yes output=none',
    '} on-error={}',
  ].join('\n') + '\n';
}

/** Valida el estado de conexión recibido (v2, o v1 durante un despliegue); descarta campos y líneas inválidas. */
function parseDevicesReport(body) {
  const lines = String(body || '').split(/\r?\n/);
  const version = lines[0].trim();
  if (version !== 'v1' && version !== 'v2') throw new Error('formato desconocido');
  const width = version === 'v2' ? 16 : 10;
  const ip = (v) => { const t = String(v || '').trim(); return /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(t) ? t : ''; };
  const word = (v, re, max) => { const t = String(v || '').trim(); return re.test(t) ? t.slice(0, max) : ''; };
  const iface = (v) => word(v, /^[A-Za-z0-9._-]{0,64}$/, 32);
  const host = (v) => word(v, /^[A-Za-z0-9._-]{0,255}$/, 40);
  const time = (v) => word(v, /^[0-9a-z:]{0,24}$/, 24);
  const state = (v) => word(v, /^[a-z-]{0,16}$/, 16);
  const yes = (v) => String(v).trim() === 'true';
  const items = [];
  const near = [];
  const net = { dhcp: [], hotspot: [], static_leases: [] };
  const seen = new Set();
  for (const raw of lines.slice(1)) {
    const p = raw.split('|');
    if (p[0] === 'D' && p.length === 6 && net.dhcp.length < 5) {
      net.dhcp.push({ name: iface(p[1]), iface: iface(p[2]), lease_time: time(p[3]), ranges: word(p[4], /^[0-9.,;/-]{0,200}$/, 200), disabled: yes(p[5]) });
      continue;
    }
    if (p[0] === 'H' && p.length === 7 && net.hotspot.length < 3) {
      net.hotspot.push({ name: iface(p[1]), iface: iface(p[2]), pool: iface(p[3]), per_mac: time(p[4]), idle: time(p[5]), keepalive: time(p[6]) });
      continue;
    }
    const mac = String(p[1] || '').trim().toUpperCase();
    if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac) || seen.has(p[0] + mac)) continue;
    if (p[0] === 'B' && p.length === width && items.length < 100) {
      seen.add(p[0] + mac);
      const item = {
        mac, arp_ip: ip(p[2]), arp_iface: iface(p[3]), lease_ip: ip(p[4]), lease_status: state(p[5]),
        host_name: host(p[6]), host_ip: ip(p[7]), bypassed: yes(p[8]), authorized: yes(p[9]),
      };
      if (width === 16) {
        Object.assign(item, {
          arp_status: state(p[10]), lease_dynamic: yes(p[11]), lease_seen: time(p[12]), host_idle: time(p[13]),
          exempt_rule: num(p[14]) || 0, exempt_packets: num(p[15]) || 0,
        });
      }
      items.push(item);
    } else if (p[0] === 'N' && p.length === 5 && near.length < 20) {
      seen.add(p[0] + mac);
      near.push({ mac, arp_ip: ip(p[2]), arp_iface: iface(p[3]), host_name: host(p[4]) });
    } else if (p[0] === 'K' && p.length === 5 && net.static_leases.length < 40) {
      seen.add(p[0] + mac);
      net.static_leases.push({ mac, ip: ip(p[2]), status: state(p[3]), disabled: yes(p[4]) });
    }
  }
  return { items, near, net };
}

/** RSC de solo lectura: qué ocupa el disco (archivos, paquetes y funciones que guardan en flash). */
function buildDiskReport(apiBase, token) {
  assertSafe(apiBase, token);
  const count = (key, expr) => `  :do { :set d ($d . "X|${key}|" . ${expr} . "\\n") } on-error={}`;
  return [
    '# ROYOTA uso del disco (solo lectura)',
    ':do {',
    '  ' + KEEP_FN,
    '  :local d "v1\\n"; :local n 0',
    '  :do { :foreach i in=[/file find] do={ :if ($n < 60) do={ :set n ($n + 1); :local s -1; :do { :set s [/file get $i size] } on-error={}; :local w ""; :do { :set w [:tostr [/file get $i last-modified]] } on-error={}; :set d ($d . "F|" . [/file get $i name] . "|" . [:tostr $s] . "|" . [/file get $i type] . "|" . $w . "\\n") } } } on-error={}',
    '  :do { :foreach i in=[/system package find] do={ :local s ""; :do { :set s [:tostr [/system package get $i size]] } on-error={}; :set d ($d . "P|" . [/system package get $i name] . "|" . [/system package get $i version] . "|" . $s . "|" . [/system package get $i disabled] . "\\n") } } on-error={}',
    count('certificados', '[:len [/certificate find]]'),
    count('crl_store', '[:tostr [/certificate settings get crl-store]]'),
    count('crl_download', '[:tostr [/certificate settings get crl-download]]'),
    count('graficas', '([:len [/tool graphing interface find]] + [:len [/tool graphing queue find]] + [:len [/tool graphing resource find]])'),
    count('log_disco', '[:len [/system logging find where action="disk"]]'),
    count('leases_disco', '[:tostr [/ip dhcp-server config get store-leases-disk]]'),
    count('cookies', '[:len [/ip hotspot cookie find]]'),
    count('usuarios', '[:len [/ip hotspot user find]]'),
    count('scripts', '[:len [/system script find]]'),
    count('programador', '[:len [/system scheduler find]]'),
    count('nat', '[:len [/ip firewall nat find]]'),
    count('mangle', '[:len [/ip firewall mangle find]]'),
    count('raw', '[:len [/ip firewall raw find]]'),
    count('address_list', '[:len [/ip firewall address-list find where dynamic=no]]'),
    count('walled', '([:len [/ip hotspot walled-garden find]] + [:len [/ip hotspot walled-garden ip find]])'),
    count('colas', '[:len [/queue simple find where dynamic=no]]'),
    count('drop_no_auth', '[:len [/ip firewall filter find where chain="forward" and action="drop" and hotspot~"auth"]]'),
    count('escrituras_total', '[:tostr [/system resource get write-sect-total]]'),
    count('bloques_malos', '[:tostr [/system resource get bad-blocks]]'),
    '  :do { :local ids [/log find where message~"(could not save|not enough|flash|disk)"]; :local l [:len $ids]; :if ($l > 0) do={ :local f ($l - 5); :if ($f < 0) do={ :set f 0 }; :foreach i in=[:pick $ids $f $l] do={ :set d ($d . "L|" . [:tostr [/log get $i time]] . "|" . [/log get $i message] . "\\n") } } } on-error={}',
    '  /tool fetch url="' + apiBase + '/api/mikrotik/sync/disk-report" http-method=post http-header-field="Content-Type:text/plain,X-Sync-Token:' + token + '" http-data=$d check-certificate=yes output=none',
    '} on-error={}',
  ].join('\n') + '\n';
}

/** Valida el reporte del disco; texto saneado y con topes. */
function parseDiskReport(body) {
  const lines = String(body || '').split(/\r?\n/);
  if (lines[0].trim() !== 'v1') throw new Error('formato desconocido');
  const txt = (v, max) => String(v || '').replace(/[^A-Za-z0-9 ._/:,()%+-]/g, '').trim().slice(0, max);
  const out = { files: [], packages: [], info: {}, log: [] };
  for (const raw of lines.slice(1)) {
    const p = raw.split('|');
    if (p[0] === 'F' && p.length === 5 && out.files.length < 60) out.files.push({ name: txt(p[1], 80), size: num(p[2]), type: txt(p[3], 24), time: txt(p[4], 24) });
    else if (p[0] === 'P' && p.length === 5 && out.packages.length < 20) out.packages.push({ name: txt(p[1], 32), version: txt(p[2], 24), size: txt(p[3], 16), disabled: p[4].trim() === 'true' });
    else if (p[0] === 'X' && p.length === 3 && /^[a-z_]{2,20}$/.test(p[1])) out.info[p[1]] = txt(p[2], 24);
    else if (p[0] === 'L' && p.length >= 3 && out.log.length < 5) out.log.push({ time: txt(p[1], 24), message: txt(p.slice(2).join(' '), 160) });
  }
  if (!out.files.length && !out.packages.length) throw new Error('reporte vacío');
  return out;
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
  forceStorageReport,
  storageReportDue, forceAfterCleanup, exemptDue, bindingsReportDue, exemptEnabled, buildStorageReport, parseStorageReport, buildExemptRules,
  buildBindingsReport, parseBindingsReport, buildDevicesReport, parseDevicesReport,
  diskReportDue, buildDiskReport, parseDiskReport,
  EXEMPT_PREFIX, MAX_EXEMPT,
  _reset: () => { lastStorageAt = 0; lastExemptAt = 0; pendingExemptForce = false; lastBindingsAt = 0; pendingBindings = false; lastDiskAt = 0; },
};
