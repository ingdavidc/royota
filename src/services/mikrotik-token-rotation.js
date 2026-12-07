'use strict';
/**
 * Rotación del token de Cloud SYNC entregada por el propio SYNC ya con TLS (nunca por GitHub Pages).
 * El servidor acepta a la vez MIKROTIK_SYNC_TOKEN y MIKROTIK_SYNC_TOKEN_NEXT. Armado explícito y UNA sola entrega,
 * solo a una petición autenticada con el token vigente EN CABECERA (el SYNC antiguo, sin TLS, usaba la URL).
 * El router comprueba que el servidor acepta el token nuevo antes de cambiar nada. Mientras ambos sigan configurados,
 * cualquier estado intermedio sigue comunicando. Confirmación: llega un pulso autenticado con el token nuevo.
 */
const { assertSafeSyncParams } = require('./mikrotik-sync-recovery');

const WINDOW_MS = 10 * 60_000;
// RouterOS no tiene "replace".
const REP_FN = ':local rep do={ :local o ""; :local t $s; :local p [:find $t $a]; :while ([:typeof $p] = "num") do={ :set o ($o . [:pick $t 0 $p] . $b); :set t [:pick $t ($p + [:len $a]) [:len $t]]; :set p [:find $t $a] }; :return ($o . $t) };';

let rot = null; // { state, armedAt }
let newSeenAt = 0;

const tokensListos = ({ current, next }) =>
  /^[A-Za-z0-9._~+/=-]{8,256}$/.test(current || '') && /^[A-Za-z0-9._~+/=-]{32,256}$/.test(next || '') &&
  current !== next && !next.includes(current) && !current.includes(next);

function arm(tokens) {
  if (!tokensListos(tokens)) throw new Error('Configure MIKROTIK_SYNC_TOKEN_NEXT (32 caracteres o más, distinto del actual).');
  rot = { state: 'pending', armedAt: Date.now() };
  newSeenAt = 0;
}

function status(tokens) {
  if (rot && ['pending', 'delivered'].includes(rot.state) && Date.now() - rot.armedAt > WINDOW_MS) rot.state = 'unconfirmed';
  return { state: rot ? rot.state : 'idle', listo: tokensListos(tokens), tokenNuevoVisto: newSeenAt ? new Date(newSeenAt).toISOString() : null };
}

function acknowledge(s) { if (rot && s === 'failed' && rot.state !== 'ok') rot.state = 'failed'; }

function buildRotationRsc({ apiUrl, current, next }) {
  const origin = assertSafeSyncParams(apiUrl, current);
  assertSafeSyncParams(apiUrl, next);
  const ack = `${origin}/api/mikrotik/sync/ack`;
  return [
    '# ROYOTA rotacion del token SYNC',
    ':do {',
    `  :local royOld "${current}"; :local royNew "${next}";`,
    `  ${REP_FN}`,
    '  :local sid [/system script find where name="sync-cloud-vouchers"];',
    '  :if ([:len $sid] != 1) do={ :error "sin SYNC" };',
    '  :local src [/system script get $sid source];',
    '  :if (([:typeof [:find $src "check-certificate=yes"]] != "num") || ([:typeof [:find $src "check-certificate=no"]] = "num")) do={ :error "SYNC sin TLS" };',
    '  :if ([:typeof [:find $src $royOld]] != "num") do={ :error "token vigente no encontrado" };',
    // Si el servidor no acepta el token nuevo, el fetch falla y no se cambia nada.
    `  /tool fetch url="${ack}?rot=prueba" http-header-field=("X-Sync-Token:" . $royNew) check-certificate=yes output=none;`,
    '  :foreach i in=[/system script find] do={ :local s [/system script get $i source]; :if ([:typeof [:find $s $royOld]] = "num") do={ /system script set $i source=[$rep s=$s a=$royOld b=$royNew] } };',
    '  :foreach i in=[/system scheduler find] do={ :local s [/system scheduler get $i on-event]; :if ([:typeof [:find $s $royOld]] = "num") do={ /system scheduler set $i on-event=[$rep s=$s a=$royOld b=$royNew] } };',
    '  :do { /system script run "royota-canal-b-respaldar" } on-error={};',
    '  :log warning "ROYOTA: token de sincronizacion actualizado";',
    '} on-error={',
    '  :log error "ROYOTA: rotacion de token no aplicada";',
    `  :do { /tool fetch url="${ack}?rot=failed" http-header-field="X-Sync-Token:${current}" check-certificate=yes output=none } on-error={};`,
    '}',
  ].join('\n') + '\n';
}

/** RSC que debe viajar en esta respuesta de SYNC (o ''). */
function nextRsc({ apiUrl, current, next, matched, viaHeader }) {
  if (viaHeader && next && matched === next) {
    newSeenAt = Date.now();
    if (rot && rot.state !== 'idle') rot.state = 'ok';
    return '';
  }
  if (status({ current, next }).state !== 'pending' || !viaHeader || matched !== current || !tokensListos({ current, next })) return '';
  rot.state = 'delivered'; // una sola entrega
  return buildRotationRsc({ apiUrl, current, next });
}

module.exports = { arm, status, acknowledge, nextRsc, buildRotationRsc };
