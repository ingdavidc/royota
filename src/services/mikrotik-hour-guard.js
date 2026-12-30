'use strict';
/**
 * Las fichas de 1 hora duran la hora completa.
 *
 * Los perfiles «1 Hora Basico» y «1 Hora Premium» del router traían un on-login viejo que creaba un programador `exp-<ficha>` con
 * `interval=1h start-time=startup`. RouterOS cuenta ese intervalo desde el arranque del router, no desde la entrada del cliente: todas
 * las fichas de 1 hora se borraban a la vez, en el mismo minuto de cada hora, y algunas duraban pocos minutos.
 *
 * Aquí se vacía ese on-login y se quitan los programadores que dejó. El tiempo lo siguen llevando `limit-uptime` y el cierre del
 * servidor, igual que en las fichas de 5 horas y de 1 día. No toca fichas, sesiones ni otros perfiles, y no reinicia nada.
 *
 * Viaja con las reglas de los equipos autorizados (cada 10 min y tras un arranque) y solo escribe si encuentra ese script.
 * ENABLE_HOUR_GUARD=false deja de enviarlo.
 */
const PROFILES = '^1 Hora (Basico|Premium)\\$'; // en RouterOS el $ va escapado dentro de las comillas
const FAULT = 'start-time=startup';
const P = '/ip hotspot user profile';
const S = '/system scheduler';

const hourGuardEnabled = () => String(process.env.ENABLE_HOUR_GUARD || 'true').toLowerCase() !== 'false';

function buildHourGuard({ apiBase, token }) {
  if (!/^https?:\/\/[A-Za-z0-9.:-]+$/.test(apiBase || '') || !/^[A-Za-z0-9._~+/=-]{8,256}$/.test(token || '')) throw new Error('Configuración incompatible');
  const faulty = (p) => `[:typeof [:find [:tostr [${P} get ${p} on-login]] "${FAULT}"]] = "num"`;
  const old = (s) => `([${S} get ${s} interval] = 1h) and ([:typeof [:find [:tostr [${S} get ${s} on-event]] "/ip hotspot user remove"]] = "num")`;
  return [
    '# ROYOTA fichas de 1 hora completas',
    ':do {',
    '  :local royH 0; :local royF 0; :local royB 0; :local royS 0; :local royL 0',
    `  :foreach p in=[${P} find where name~"${PROFILES}"] do={`,
    '    :set royH ($royH + 1)',
    `    :do { :if (${faulty('$p')}) do={ ${P} set $p on-login=""; :set royF ($royF + 1) } } on-error={}`,
    `    :do { :if (${faulty('$p')}) do={ :set royB ($royB + 1) } } on-error={ :set royB ($royB + 1) }`,
    '  }',
    // Primero los perfiles: así no nace otro programador mientras se quitan los que quedaron.
    `  :foreach s in=[${S} find where name~"^exp-"] do={`,
    `    :do { :if (${old('$s')}) do={ :set royL ($royL + 1); ${S} remove $s; :set royS ($royS + 1); :set royL ($royL - 1) } } on-error={}`,
    '  }',
    `  /tool fetch url=("${apiBase}/api/mikrotik/sync/hour-guard?h=" . $royH . "&f=" . $royF . "&b=" . $royB . "&s=" . $royS . "&l=" . $royL) http-header-field="X-Sync-Token:${token}" check-certificate=yes output=none`,
    '} on-error={}',
  ].join('\n') + '\n';
}

/** h: perfiles de 1 hora; f: corregidos ahora; b: aún con el script viejo; s: programadores quitados ahora; l: programadores viejos sin quitar. */
function parseHourGuard(query) {
  const num = (v) => { if (typeof v !== 'string' || !/^\d{1,3}$/.test(v)) throw new Error('Reporte inválido'); return Number(v); };
  return { hour_profiles: num(query.h), fixed_now: num(query.f), still_faulty: num(query.b), timers_removed: num(query.s), timers_left: num(query.l) };
}

module.exports = { buildHourGuard, parseHourGuard, hourGuardEnabled };
