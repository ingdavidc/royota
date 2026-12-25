'use strict';
/**
 * Una ficha, un equipo.
 *
 *  1) Compartir internet (hotspot, Bluetooth o USB): el equipo que comparte reenvía paquetes y, al reenviarlos, les resta 1 al TTL.
 *     La regla entrega a los clientes todo con TTL=1: al equipo que puso la ficha le sirve, pero ya no lo puede reenviar a otro.
 *  2) Perfiles de las fichas: un solo equipo a la vez (shared-users=1). Solo escribe si alguno permite más.
 *
 * No toca los equipos propios (192.168.20.2 a .20) ni el SYNC, que sale por la WAN. No impide aplicaciones de proxy, ni que alguien
 * copie la MAC de un equipo conectado: en una red WiFi abierta el router no puede distinguirlos.
 *
 * Viaja con las reglas de los equipos autorizados (cada 10 min) y solo escribe lo que falte: se rehace tras un apagón. Si alguien
 * deshabilita la regla a mano en el router, no la vuelve a activar. ENABLE_SHARE_GUARD=false la retira en el siguiente ciclo.
 */
const COMMENT = 'ROYOTA sin compartir v1';
const EQUIPMENT = '192.168.20.2-192.168.20.20';
const PROFILES = '^[0-9]+ (Hora|Dia)';
const MIN_FREE = 150 * 1024;
const M = '/ip firewall mangle';
const P = '/ip hotspot user profile';

const shareGuardEnabled = () => String(process.env.ENABLE_SHARE_GUARD || 'true').toLowerCase() !== 'false';

function buildShareGuard({ apiBase, token, enabled = shareGuardEnabled(), equipment = EQUIPMENT }) {
  if (!/^https?:\/\/[A-Za-z0-9.:-]+$/.test(apiBase || '') || !/^[A-Za-z0-9._~+/=-]{8,256}$/.test(token || '') || !/^[0-9.]+-[0-9.]+$/.test(equipment)) {
    throw new Error('Configuración incompatible');
  }
  const work = enabled ? [
    '    :if ([:len [/interface find where name="bridge-hotspot"]] != 1) do={ :error "sin bridge-hotspot" }',
    `    :foreach p in=[${P} find where name~"${PROFILES}"] do={`,
    '      :set royK ($royK + 1)',
    `      :if ([:typeof [:find [:tostr [${P} get $p on-login]] "mac-address"]] = "num") do={ :set royB ($royB + 1) }`,
    `      :if ([:tostr [${P} get $p shared-users]] != "1") do={ :set royM ($royM + 1); ${P} set $p shared-users=1 }`,
    '    }',
    `    :if ([:len [${M} find where comment="${COMMENT}"]] = 0) do={`,
    `      :if ([/system resource get free-hdd-space] < ${MIN_FREE}) do={ :error "poco espacio" }`,
    `      ${M} add chain=postrouting out-interface=bridge-hotspot dst-address=!${equipment} action=change-ttl new-ttl=set:1 passthrough=yes comment="${COMMENT}"`,
    '    }',
  ] : [`    ${M} remove [find where comment="${COMMENT}"]`];
  return [
    `# ROYOTA una ficha, un equipo${enabled ? '' : ' (deshabilitado)'}`,
    ':do {',
    '  :local royK 0; :local royB 0; :local royM 0',
    '  :do {',
    ...work,
    '  } on-error={}',
    `  :local royN [:len [${M} find where comment="${COMMENT}" and !disabled]]`,
    `  /tool fetch url=("${apiBase}/api/mikrotik/sync/share-guard?n=" . $royN . "&k=" . $royK . "&b=" . $royB . "&m=" . $royM) http-header-field="X-Sync-Token:${token}" check-certificate=yes output=none`,
    '} on-error={}',
  ].join('\n') + '\n';
}

/** n: regla activa; k: perfiles de fichas; b: los que además ligan la ficha al primer equipo; m: los que permitían más de un equipo. */
function parseShareGuard(query) {
  const num = (v) => { if (!/^\d{1,3}$/.test(String(v ?? ''))) throw new Error('Reporte inválido'); return Number(v); };
  return { share_rule: num(query.n), voucher_profiles: num(query.k), bound_profiles: num(query.b), fixed_profiles: num(query.m) };
}

module.exports = { buildShareGuard, parseShareGuard, shareGuardEnabled, COMMENT, EQUIPMENT, MIN_FREE };
