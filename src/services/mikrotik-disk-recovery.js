'use strict';
/**
 * Recuperación automática del disco lleno del router (hEX S, 16 MB).
 *
 * Causa: una versión vieja del acceso de pago repitió las mismas 78 reglas "ROYOTA checkout drop v1 N" hasta 20.565.
 * Sin espacio, el router no guarda ningún cambio y cada apagón lo devuelve a esa configuración vieja. Además, con esas
 * reglas cada consulta al cortafuegos tarda segundos: el 24 dic los reportes y las reglas de los equipos autorizados
 * se acumularon sin terminar y el AP RIO quedó sin internet.
 *
 * Por eso la limpieza va primero y sola. Al arrancar el servidor, tras un reinicio del router o si un reporte trae
 * repetidas, se envían pasos cortos que informan su resultado (/sync/disk-step). Mientras haya repetidas no se envía nada
 * pesado (busy). Un router sano responde al primer paso en un instante y todo sigue normal en el SYNC siguiente.
 *
 * Cómo guarda RouterOS 7 (medido en CHR 7.25.1): la configuración es un diario en archivos de unos 128 KB. Borrar también
 * escribe, y para recuperar un archivo viejo antes copia a otro lo que sigue vigente. Con 160 KB libres o más, cada tanda
 * queda guardada y deja más espacio que antes. Con 140 KB o menos el disco vuelve a 0 y lo borrado no queda guardado.
 *
 * Cada paso:
 *  1) Con menos de 160 KB libres, hace que la configuración se compacte. Primero libera el historial de la consola (la
 *     lista de comandos escritos en la terminal). Si el programador "cloud-sync-scheduler" tiene permisos limitados
 *     (read,write,test), el router lo niega; con esos mismos permisos las variables globales no se comparten entre SYNC y
 *     ningún candado funciona. En ese caso quita una página de fábrica del hotspot que ROYOTA no usa: con 1,2 KB libres el
 *     router ya puede compactar y quedan unos 188 KB.
 *  2) Conserva la primera copia de cada una de las 78 reglas y borra una tanda de las demás.
 * Si no consigue espacio en tres pasos seguidos, borra solo en memoria: no queda guardado, pero el router vuelve a responder.
 * El resultado dice qué pasó: un paso que se pierde en el camino se vuelve a enviar. Si dos pasos se enciman no hay daño
 * (la primera copia de cada regla nunca se borra); solo se pierde tiempo.
 *
 * No reinicia el router, no borra otros archivos y no toca ninguna otra regla. ENABLE_DISK_RECOVERY=false lo apaga.
 */

const RULE_PREFIX = 'ROYOTA checkout drop v1 ';
const DISTINCT_RULES = 78;
const MIN_SPACE = 160 * 1024;
const BATCH = 600; // reglas por tanda: más o menos un archivo del diario; con más espacio libre, o si nada se guarda, tandas más grandes
const RESEND_MS = 60_000; // el primer paso, si no llega su resultado (el servidor pudo estar dormido y el router no esperó)
const RESEND_NEXT_MS = 120_000; // los siguientes: un paso puede tardar más de un minuto
const MAX_ACTIVE_MS = 60 * 60_000;
const NO_RESULT_MS = 10 * 60_000; // si no llega ningún resultado, lo demás no se detiene más de 10 min
const RELOAD_HOLD_MS = 120_000;
const RELIEF_EVERY_MS = 6 * 60 * 60_000;
const MAX_SESSIONS = 3;
const NO_SPACE_TRIES = 3;
// Qué pasó con el historial de la consola en el paso.
const RELIEF = { NOT_NEEDED: 0, DONE: 1, DENIED: 2, FAILED: 3 };
// Archivos que ROYOTA no usa, uno por vez: la página de anuncios (solo sirve si un perfil tiene "advertise"), el esquema XML de
// WISPr y el respaldo que el router guardó antes de configurarse en noviembre. Las demás páginas xml/ las piden los iPhone.
const SPARE_FILES = ['hotspot/radvert.html', 'hotspot/xml/WISPAccessGatewayParam.xsd', 'auto-before-reset.backup'];
const NUDGES = 5; // cambios de prueba para que el router vuelva a intentar guardar

const NUDGE = 'ROYOTA guardar';

const enabled = () => String(process.env.ENABLE_DISK_RECOVERY || 'true').toLowerCase() !== 'false';
const FREE = '[/system resource get free-hdd-space]';

/** RSC de un paso. `force`: borra aunque no haya espacio para guardarlo. */
function buildStep({ apiBase, token, force = false }) {
  if (!/^https:\/\/[A-Za-z0-9.-]+(:\d{2,5})?$/.test(String(apiBase || ''))) throw new Error('URL base inválida');
  if (!/^[A-Za-z0-9._~+/=-]{8,256}$/.test(String(token || ''))) throw new Error('Token inválido');
  const F = '/ip firewall filter';
  return [
    `# ROYOTA disco: paso de limpieza${force ? ' (solo en memoria)' : ''}`,
    ':do {',
    // Los SYNC pueden encimarse: un paso no empieza si otro sigue en curso (máximo 4 min).
    '  :global royotaDisco; :local up [/system resource get uptime]',
    '  :if (([:typeof $royotaDisco] = "time") && ($up >= $royotaDisco) && (($up - $royotaDisco) < 4m)) do={ :error "otro paso en curso" }',
    '  :set royotaDisco $up',
    '  :do {',
    `    :local h ${RELIEF.NOT_NEEDED}; :local a 0; :local q -1; :do { :set q [:len [/system scheduler get [find where name="cloud-sync-scheduler"] policy]] } on-error={}`,
    ...(force ? [] : [
      `    :if (${FREE} < ${MIN_SPACE}) do={`,
      `      :onerror m in={ /console clear-history; :set h ${RELIEF.DONE} } do={ :set h ${RELIEF.FAILED}; :if ([:typeof [:find $m "permission"]] = "num") do={ :set h ${RELIEF.DENIED} } }`,
      `      :local w 0; :while (($h = ${RELIEF.DONE}) && ($w < 15) && (${FREE} < ${MIN_SPACE})) do={ :delay 2s; :set w ($w + 1) }`,
      '      :local v 0; :do { :set v [:len [/ip hotspot user profile find where advertise=yes]] } on-error={ :set v 1 }',
      `      :foreach z in={${SPARE_FILES.map((x) => `"${x}"`).join(';')}} do={ :if ((${FREE} < ${MIN_SPACE}) && ($v = 0)) do={`,
      '        :local i [/file find where name=("flash/" . $z) or name=$z]',
      `        :if ([:len $i] = 1) do={ :do { /file remove $i; :set a ($a + 1); :set w 0; :while (($w < 10) && (${FREE} < ${MIN_SPACE})) do={ :delay 2s; :set w ($w + 1) } } on-error={} }`,
      '      } }',
      // El router solo reintenta guardar cuando algo cambia: se agrega y se quita una regla deshabilitada.
      `      :local g 0; :while (($g < ${NUDGES}) && (${FREE} < ${MIN_SPACE})) do={ :do { ${F} add chain=royota-guardar action=accept disabled=yes comment="${NUDGE}"; ${F} remove [find where comment="${NUDGE}"] } on-error={}; :set g ($g + 1); :delay 2s }`,
      '    }',
    ]),
    `    :local f [${F} find where chain="royota-checkout-filter" and dynamic=no and comment~"^${RULE_PREFIX}([1-9]|[1-6][0-9]|7[0-8])\\$"]`,
    `    :local n [:len $f]; :local r 0; :local s ${FREE}`,
    `    :if (($n > ${DISTINCT_RULES})${force ? '' : ` && ($s >= ${MIN_SPACE})`}) do={`,
    `      :local b ${force ? BATCH * 3 : BATCH}; ${force ? '' : `:if ($s > 524288) do={ :set b ${BATCH * 2} }; :if ($s > 1048576) do={ :set b ${BATCH * 3} }`}`,
    // Se recorre desde la primera hasta ver las 78 distintas; lo que se repite es copia, y todo lo que sigue también.
    '      :local k ","; :local d 0; :local p 0; :local x [:toarray ""]',
    `      :while (($d < ${DISTINCT_RULES}) && ($p < $n) && ($p < ${BATCH})) do={`,
    `        :local i ($f->$p); :local c ([${F} get $i comment] . ",")`,
    '        :if ([:typeof [:find $k ("," . $c)]] = "nil") do={ :set k ($k . $c); :set d ($d + 1) } else={ :set x ($x, $i) }',
    '        :set p ($p + 1)',
    '      }',
    `      :if ($d = ${DISTINCT_RULES}) do={ :set x ($x, [:pick $f $p ($p + $b)]) }`,
    `      :do { ${F} remove $x; :set r [:len $x] } on-error={ :set r -1 }`,
    '    }',
    '    :local ok false',
    `    :for t from=1 to=3 do={ :if (!$ok) do={ :do { /tool fetch url=("${apiBase}/api/mikrotik/sync/disk-step?n=" . $n . "&r=" . $r . "&f=" . ${FREE} . "&h=" . $h . "&a=" . $a . "&p=" . $q) http-header-field="X-Sync-Token:${token}" check-certificate=yes output=none; :set ok true } on-error={ :delay 2s } } }`,
    '  } on-error={}',
    '  :set royotaDisco ""',
    '} on-error={}',
  ].join('\n') + '\n';
}

/** Valida el resultado de un paso: n reglas v1 antes, r borradas (-1 si falló), f bytes libres, h historial (RELIEF), a archivos quitados y p permisos del programador (10 = todos). */
function parseStep(q = {}) {
  const num = (v, min) => { const s = String(v ?? '').trim(); return /^-?\d{1,12}$/.test(s) && Number(s) >= min ? Number(s) : null; };
  const n = num(q.n, 0);
  if (n === null) throw new Error('paso inválido');
  const h = num(q.h, 0);
  return { n, r: num(q.r, -1) ?? -1, f: num(q.f, 0), h: h !== null && h <= RELIEF.FAILED ? h : null, a: num(q.a, 0) ?? 0, p: num(q.p, 0) };
}

function createDiskRecovery({ log = () => {}, now: clock = Date.now } = {}) {
  // Al arrancar el servidor no se sabe cómo está el router: el primer paso lo dice.
  const st = { active: true, since: 0, sentAt: 0, waiting: false, results: 0, noSpace: 0, force: false, left: null, rebootAt: 0, sessions: 0, lastReliefAt: 0, relief: null, files: 0, policies: null, done: false };

  function start() {
    Object.assign(st, { active: true, since: 0, sentAt: 0, waiting: false, results: 0, noSpace: 0, force: false, left: null, done: false });
  }

  function finish(why) {
    if (!st.active) return;
    Object.assign(st, { active: false, waiting: false, rebootAt: 0, done: true });
    log(`[Disco] limpieza terminada: ${why}`);
  }

  /** El router acaba de arrancar: puede haber vuelto a la configuración vieja. */
  function onReboot(now = clock()) {
    if (!enabled()) return;
    st.sessions = 0;
    start();
    st.rebootAt = now;
  }

  /** Reporte de memoria periódico: vuelve a limpiar si hay repetidas (máximo 3 veces por arranque) o si falta espacio. */
  function observe(report, now = clock()) {
    if (!enabled() || !report || st.active) return;
    const v1 = report.v1_rules;
    if (v1 !== null && v1 !== undefined && v1 > DISTINCT_RULES) {
      if (st.sessions < MAX_SESSIONS) { st.sessions += 1; start(); }
    } else if (report.free_hdd !== null && report.free_hdd !== undefined && report.free_hdd < MIN_SPACE && now - st.lastReliefAt >= RELIEF_EVERY_MS) start();
  }

  /** Paso que toca enviar en este SYNC, o ''. */
  function nextRsc({ apiBase, token }, now = clock()) {
    if (!enabled() || !st.active) return '';
    if (!st.since) st.since = now;
    if (now - st.since > MAX_ACTIVE_MS) { finish('se agotó el tiempo'); return ''; }
    if (st.waiting && now - st.sentAt < (st.results ? RESEND_NEXT_MS : RESEND_MS)) return '';
    const rsc = buildStep({ apiBase, token, force: st.force });
    st.waiting = true;
    st.sentAt = now;
    if (!st.force) st.lastReliefAt = now;
    return rsc;
  }

  /** Resultado de un paso (parseStep). */
  function onStep({ n, r, f, h = null, a = 0, p = null }) {
    if (h) st.relief = h; // 0 = no hizo falta: se conserva lo último que se supo
    st.files += a;
    if (p !== null) st.policies = p;
    if (!st.active) return;
    st.waiting = false;
    st.results += 1;
    st.left = Math.max(0, n - Math.max(r, 0) - DISTINCT_RULES);
    if (n <= DISTINCT_RULES) return finish(`${n} reglas v1, ${f} bytes libres`);
    if (r === 0 && f !== null && f < MIN_SPACE) {
      st.noSpace += 1;
      if (st.noSpace >= NO_SPACE_TRIES && !st.force) { st.force = true; log('[Disco] sin espacio para guardar: se limpia solo en memoria'); }
    } else st.noSpace = 0;
    log(`[Disco] ${n} reglas v1, borradas ${r}, ${f} bytes libres`);
  }

  /** true mientras el router pueda tener las reglas repetidas: no enviarle nada pesado. */
  const busy = (now = clock()) => enabled() && st.active && (st.results > 0 || !st.since || now - st.since < NO_RESULT_MS);

  /** Recién arrancado, la recarga espera el primer resultado para no gastar el espacio que se está consiguiendo. */
  const holdReload = (now = clock()) => enabled() && st.active && st.rebootAt > 0 && st.results === 0 && now - st.rebootAt < RELOAD_HOLD_MS;

  /** true una sola vez al terminar: conviene pedir ya los reportes y rehacer las reglas de los equipos. */
  function takeDone() {
    const d = st.done;
    st.done = false;
    return d;
  }

  /** Resumen para el reporte guardado en Firestore. */
  const summary = () => ({
    disk_relief_at: st.lastReliefAt ? new Date(st.lastReliefAt).toISOString() : '',
    disk_relief: st.relief ? ['', 'historial liberado', 'el router negó liberar el historial', 'falló'][st.relief] + (st.files ? `; archivos sin uso quitados: ${st.files}` : '') : '',
    disk_sched_policies: st.policies,
    disk_cleanup: st.active && st.left ? `faltan ${st.left} repetidas${st.force ? ', solo en memoria' : ''}` : '',
  });

  return { onReboot, observe, nextRsc, onStep, busy, holdReload, takeDone, summary, _state: st };
}

module.exports = { createDiskRecovery, buildStep, parseStep, DISTINCT_RULES, MIN_SPACE, BATCH, RESEND_MS, RESEND_NEXT_MS, SPARE_FILES, MAX_ACTIVE_MS, NO_RESULT_MS, RELOAD_HOLD_MS, RELIEF_EVERY_MS, MAX_SESSIONS, NO_SPACE_TRIES, RELIEF };
