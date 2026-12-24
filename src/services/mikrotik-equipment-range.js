'use strict';
/**
 * Rango de los equipos propios (AP, TV, tablet, celular del administrador): 192.168.20.2 a 192.168.20.20.
 * Los clientes reciben IP desde 192.168.20.21 en adelante.
 *
 * Por cada MAC con un ip-binding "bypassed" y habilitado, el router asegura:
 *  1) Que quede exenta por MAC. Un binding con IP solo aplica si el equipo tiene justo esa IP; si la recibió por DHCP
 *     casi nunca coincide y el router le pide ficha. Se agrega un registro gemelo sin IP ("ROYOTA MAC ...").
 *  2) Que tenga una IP reservada del rango de equipos: la de su binding si está libre; si no, la primera libre.
 *     Se crea la reserva y se quita su préstamo dinámico: el equipo sigue con su IP y su internet hasta que renueva,
 *     y ahí toma la reservada (probado en CHR 7.25.1 con un cliente DHCP real).
 *     La reserva se ata al identificador DHCP del equipo. Los AP Ruijie tienen un monitor ("dhcpmon_discover") que pide
 *     otra IP con la misma MAC: sin esto, el router rechaza cada renovación del AP y lo obliga a pedir su IP de nuevo.
 *  3) Que el rango de clientes no empiece antes de 192.168.20.21.
 *
 * Nunca toca reservas ni bindings hechos a mano: solo modifica o borra lo que lleva sus propios comentarios.
 * Es idempotente y se repite cada 10 min, así que se rehace solo si un reinicio vuelve a una configuración vieja.
 */

const NET = '192.168.20.';
const FIRST = 2;
const LAST = 20;
const TWIN_PREFIX = 'ROYOTA MAC ';
const LEASE_PREFIX = 'ROYOTA equipo ';
const MAX_LEASES_PER_RUN = 10;
const MAX_TWINS_PER_RUN = 20;

const equipmentEnabled = () => String(process.env.ENABLE_EQUIPMENT_RANGE || 'true').toLowerCase() !== 'false';

/** RSC que asegura el rango de equipos, o retira lo creado si está deshabilitado. */
function buildEquipmentRules(enabled = equipmentEnabled()) {
  if (!enabled) {
    return [
      '# ROYOTA rango de equipos deshabilitado',
      `:do { /ip hotspot ip-binding remove [find where comment~"^${TWIN_PREFIX}"] } on-error={}`,
      `:do { /ip dhcp-server lease remove [find where dynamic=no and comment~"^${LEASE_PREFIX}"] } on-error={}`,
    ].join('\n') + '\n';
  }
  const first = NET + FIRST;
  const last = NET + LAST;
  const clients = NET + (LAST + 1);
  return [
    `# ROYOTA equipos: ${first} a ${last}; clientes desde ${clients}`,
    ':do {',
    '  :local srv [/ip dhcp-server find where interface="bridge-hotspot" and disabled=no]',
    '  :if (([:len [/ip hotspot find where interface="bridge-hotspot" and disabled=no]] != 1) || ([:len $srv] != 1)) do={ :error "sin hotspot o DHCP unico" }',
    `  :if ([:len [/ip address find where interface="bridge-hotspot" and address~"^${NET}1/"]] != 1) do={ :error "otra red" }`,
    '  :set srv [:pick $srv 0]',
    '  :local sn [/ip dhcp-server get $srv name]',
    // Libre: nadie más la tiene en préstamos, ARP con respuesta, hotspot o bindings, y no es del router.
    '  :local royFree do={',
    '    :local o 0',
    '    :set o ($o + [:len [/ip dhcp-server lease find where address=$a]] - [:len [/ip dhcp-server lease find where address=$a and mac-address=$m]])',
    '    :set o ($o + [:len [/ip arp find where address=$a and complete]] - [:len [/ip arp find where address=$a and complete and mac-address=$m]])',
    '    :set o ($o + [:len [/ip hotspot host find where address=$a]] - [:len [/ip hotspot host find where address=$a and mac-address=$m]])',
    '    :set o ($o + [:len [/ip hotspot ip-binding find where address=$a]] - [:len [/ip hotspot ip-binding find where address=$a and mac-address=$m]])',
    '    :set o ($o + [:len [/ip address find where address~("^" . $a . "/")]])',
    '    :return ($o = 0)',
    '  }',
    // 1. Rango de clientes.
    '  :do {',
    '    :local p [/ip pool find where name=[:tostr [/ip dhcp-server get $srv address-pool]]]',
    '    :if ([:len $p] = 1) do={',
    '      :local out ""; :local ch false; :local bad false',
    '      :foreach r in=[/ip pool get [:pick $p 0] ranges] do={',
    '        :local i [:find $r "-"]; :local x [:toip [:pick $r 0 $i]]; :local y [:toip [:pick $r ($i + 1) [:len $r]]]',
    `        :if (($x >= ${NET}1) && ($x <= ${last})) do={ :if ($y > ${clients}) do={ :set x ${clients}; :set ch true } else={ :set bad true } }`,
    '        :set out ($out . "," . $x . "-" . $y)',
    '      }',
    '      :if ($ch && !$bad) do={ /ip pool set [:pick $p 0] ranges=[:pick $out 1 [:len $out]] }',
    '    }',
    '  } on-error={}',
    // 2. Exención por MAC.
    '  :local n 0',
    '  :foreach b in=[/ip hotspot ip-binding find where type="bypassed" and disabled=no] do={',
    '    :do {',
    '      :local m [/ip hotspot ip-binding get $b mac-address]',
    `      :if (([:len $m] = 17) && ([:len [:tostr [/ip hotspot ip-binding get $b address]]] > 0) && ($n < ${MAX_TWINS_PER_RUN})) do={`,
    '        :if ([:len [/ip hotspot ip-binding find where mac-address=$m and !address]] = 0) do={',
    `          /ip hotspot ip-binding add mac-address=$m type=bypassed server=[/ip hotspot ip-binding get $b server] comment=("${TWIN_PREFIX}" . [:pick [:tostr [/ip hotspot ip-binding get $b comment]] 0 40])`,
    '          :set n ($n + 1)',
    '        }',
    '      }',
    '    } on-error={}',
    '  }',
    // 3. Reserva de IP.
    '  :local seen ","; :set n 0',
    '  :foreach b in=[/ip hotspot ip-binding find where type="bypassed" and disabled=no] do={',
    '    :do {',
    '      :local m [/ip hotspot ip-binding get $b mac-address]',
    `      :if (([:len $m] = 17) && ([:typeof [:find $seen ("," . $m . ",")]] = "nil") && ($n < ${MAX_LEASES_PER_RUN})) do={`,
    '        :set seen ($seen . $m . ",")',
    // El préstamo propio del equipo es el de la IP que usa ahora; el del monitor de los AP Ruijie solo queda "offered".
    '        :local cid ""; :local main ""',
    '        :foreach d in=[/ip dhcp-server lease find where mac-address=$m and server=$sn and dynamic=yes] do={',
    '          :if (([:len [/ip hotspot host find where mac-address=$m and address=[/ip dhcp-server lease get $d address]]] > 0) || (([:len [:tostr $main]] = 0) && ([/ip dhcp-server lease get $d status] = "bound"))) do={ :set main $d; :set cid [:tostr [/ip dhcp-server lease get $d client-id]] }',
    '        }',
    '        :local sl [/ip dhcp-server lease find where mac-address=$m and dynamic=no]',
    '        :if ([:len $sl] = 0) do={',
    '          :local ip ""',
    // Orden de preferencia: la IP de su binding, la que ya usa y la primera libre.
    '          :local ops [:toarray ""]',
    '          :foreach x in=[/ip hotspot ip-binding find where mac-address=$m and type="bypassed" and disabled=no] do={ :set ops ($ops, [:tostr [/ip hotspot ip-binding get $x address]]) }',
    '          :foreach x in=[/ip hotspot host find where mac-address=$m] do={ :set ops ($ops, [:tostr [/ip hotspot host get $x address]]) }',
    `          :foreach c in=$ops do={ :if (([:len $ip] = 0) && ($c ~ "^[0-9.]+\\$")) do={ :local w [:toip $c]; :if (($w >= ${first}) && ($w <= ${last})) do={ :if ([$royFree a=$c m=$m]) do={ :set ip $c } } } }`,
    `          :for i from=${FIRST} to=${LAST} do={ :if ([:len $ip] = 0) do={ :local c ("${NET}" . $i); :if ([$royFree a=$c m=$m]) do={ :set ip $c } } }`,
    '          :if ([:len $ip] > 0) do={',
    `            :if ([:len $cid] > 0) do={ /ip dhcp-server lease add mac-address=$m address=$ip client-id=$cid server=$sn comment=("${LEASE_PREFIX}" . $m) } else={ /ip dhcp-server lease add mac-address=$m address=$ip server=$sn comment=("${LEASE_PREFIX}" . $m) }`,
    '            :set n ($n + 1)',
    '            :if ([:len [:tostr $main]] > 0) do={ /ip dhcp-server lease remove $main }',
    '          }',
    '        } else={',
    // Reserva propia: se ata al identificador con el que el equipo pide su IP.
    `          :if (([:len $sl] = 1) && ([:tostr [/ip dhcp-server lease get [:pick $sl 0] comment]] ~ "^${LEASE_PREFIX}")) do={`,
    '            :set sl [:pick $sl 0]',
    '            :local now [:tostr [/ip dhcp-server lease get $sl client-id]]',
    '            :if ([:len [:tostr $main]] > 0) do={',
    '              :if ($cid != $now) do={ /ip dhcp-server lease set $sl client-id=$cid }',
    '              /ip dhcp-server lease remove $main',
    '            } else={',
    '              :set cid [:tostr [/ip dhcp-server lease get $sl active-client-id]]',
    '              :if (([:len $now] = 0) && ([:len $cid] > 0) && ([/ip dhcp-server lease get $sl status] = "bound")) do={ /ip dhcp-server lease set $sl client-id=$cid }',
    '            }',
    '          }',
    '        }',
    '      }',
    '    } on-error={}',
    '  }',
    // 4. Limpieza de lo propio cuando el equipo deja de estar exento.
    `  :foreach b in=[/ip hotspot ip-binding find where comment~"^${TWIN_PREFIX}"] do={`,
    '    :do {',
    '      :local m [/ip hotspot ip-binding get $b mac-address]',
    '      :if (([:len [/ip hotspot ip-binding find where mac-address=$m and type="bypassed" and disabled=no]] - [:len [/ip hotspot ip-binding find where mac-address=$m and type="bypassed" and disabled=no and !address]]) = 0) do={ /ip hotspot ip-binding remove $b }',
    '    } on-error={}',
    '  }',
    `  :foreach l in=[/ip dhcp-server lease find where dynamic=no and comment~"^${LEASE_PREFIX}"] do={`,
    '    :do {',
    '      :if ([:len [/ip hotspot ip-binding find where mac-address=[/ip dhcp-server lease get $l mac-address] and type="bypassed" and disabled=no]] = 0) do={ /ip dhcp-server lease remove $l }',
    '    } on-error={}',
    '  }',
    '} on-error={}',
  ].join('\n') + '\n';
}

module.exports = { buildEquipmentRules, equipmentEnabled, TWIN_PREFIX, LEASE_PREFIX, NET, FIRST, LAST };
