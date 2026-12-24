'use strict';
/**
 * Recuperación automática del disco lleno del router (hEX S, 16 MB).
 *
 * Causa: una versión vieja del acceso de pago repitió las mismas 78 reglas "ROYOTA checkout drop v1 N" hasta 20.565.
 * Sin espacio, el router no guarda ningún cambio y cada apagón lo devuelve a esa configuración vieja.
 *
 * Cómo guarda RouterOS 7 (medido en CHR 7.25.1): la configuración es un diario en archivos de unos 128 KB. Borrar también
 * escribe, y para recuperar un archivo viejo antes copia a otro lo que sigue vigente. Por eso:
 *  - Con 160 KB libres o más, cada tanda de borrado queda guardada y deja más espacio que antes. Con 140 KB o menos, el
 *    disco vuelve a 0 y lo borrado no queda guardado ni aunque después haya espacio: hay que esperar a otro arranque.
 *  - Mientras no haya espacio, las repetidas se dejan quietas: así no se pierde la oportunidad de ese arranque.
 *
 * Qué hace:
 *  1) Espacio inicial, si hay menos de 160 KB: libera el historial de la consola (la lista de comandos escritos en la
 *     terminal), con lo que el router compacta su configuración. Si no alcanza, borra "auto-before-reset.backup", el
 *     respaldo automático de cuando se configuró el router. Va en el primer SYNC tras un reinicio, antes de recargar nada;
 *     sin reinicio, como máximo cada 6 h. Cuentan los permisos del programador "cloud-sync-scheduler", no los del script:
 *     el instalador lo crea con todos. Con uno limitado a read,write,test el router niega los dos pasos.
 *  2) Reglas v1 repetidas: una primera tanda en ese mismo SYNC y el resto según el reporte de memoria, hasta dejar una
 *     copia de cada una.
 * El router lo comprueba todo antes de actuar: con espacio y sin repetidas no hace nada.
 *
 * No reinicia el router, no borra otros archivos y no toca ninguna otra regla. ENABLE_DISK_RECOVERY=false lo apaga.
 */

const RULE_PREFIX = 'ROYOTA checkout drop v1 ';
const OLD_BACKUP = 'auto-before-reset.backup';
const DISTINCT_RULES = 78;
const MIN_SPACE = 160 * 1024;
const BATCH = 600; // reglas por tanda: más o menos un archivo del diario
const RELIEF_EVERY_MS = 6 * 60 * 60_000;
const RELIEF_SETTLE_MS = 60_000; // el primer minuto tras un reinicio es para recargar fichas y dispositivos
const BATCH_GAP_MS = 20_000; // el router tarda unos segundos en recuperar los archivos viejos
const MAX_PASSES = 3;

const enabled = () => String(process.env.ENABLE_DISK_RECOVERY || 'true').toLowerCase() !== 'false';
const LOW = `[/system resource get free-hdd-space] < ${MIN_SPACE}`;

/** Consigue el espacio inicial. No hace nada si ya hay suficiente. */
function buildRelief() {
  // El router compacta su configuración solo, en unos segundos: se espera hasta tener el espacio, máximo 30 s.
  const wait = `:local w 0; :while (($w < 15) && (${LOW})) do={ :delay 2s; :set w ($w + 1) }`;
  return [
    '# ROYOTA disco: espacio inicial para poder guardar',
    `:do { :if (${LOW}) do={ /console clear-history; ${wait} } } on-error={}`,
    `:do { :if (${LOW}) do={ :local b [/file find where name="${OLD_BACKUP}" or name="flash/${OLD_BACKUP}"]; :if ([:len $b] = 1) do={ /file remove $b; ${wait} } } } on-error={}`,
  ].join('\n') + '\n';
}

/**
 * Una tanda. Si las 78 primeras reglas v1 son distintas entre sí, todas las que siguen son copias: se borran las más
 * viejas, seguidas. Si no lo fueran, solo se borran las copias de la regla `index` (de 1 a 78).
 */
function buildDedupe(index = 1) {
  const n = Number(index);
  if (!Number.isInteger(n) || n < 1 || n > DISTINCT_RULES) throw new Error('Índice inválido');
  const F = '/ip firewall filter';
  const own = 'chain="royota-checkout-filter" and dynamic=no and comment';
  return [
    '# ROYOTA disco: borrar reglas repetidas, solo si hay espacio para guardarlo',
    ':do {',
    `  :if (${LOW}) do={ :error "sin espacio para guardar el borrado" }`,
    `  :local f [${F} find where ${own}~"^${RULE_PREFIX}([1-9]|[1-6][0-9]|7[0-8])\\$"]`,
    `  :if ([:len $f] > ${DISTINCT_RULES}) do={`,
    '    :local k ","; :local d 0',
    `    :foreach i in=[:pick $f 0 ${DISTINCT_RULES}] do={ :local c ([${F} get $i comment] . ","); :if ([:typeof [:find $k ("," . $c)]] = "nil") do={ :set k ($k . $c); :set d ($d + 1) } }`,
    `    :if ($d = ${DISTINCT_RULES}) do={ ${F} remove [:pick $f ${DISTINCT_RULES} ${DISTINCT_RULES + BATCH}] } else={`,
    `      :set f [${F} find where ${own}="${RULE_PREFIX}${n}"]`,
    `      :if ([:len $f] > 1) do={ ${F} remove [:pick $f 1 ${BATCH}] }`,
    '    }',
    '  }',
    '} on-error={}',
  ].join('\n') + '\n';
}

function createDiskRecovery({ log = () => {} } = {}) {
  const st = { relief: false, first: false, lastReliefAt: 0, left: 0, passes: 0, lastBatchAt: 0, wantReport: false };

  /** Llamar con cada reporte de memoria válido. */
  function observe(report, now = Date.now()) {
    if (!enabled() || !report) return;
    const free = report.free_hdd;
    if (free !== null && free !== undefined && free < MIN_SPACE && now - st.lastReliefAt >= RELIEF_EVERY_MS) {
      st.relief = true;
      st.passes = 0; // tras conseguir espacio vale la pena intentar de nuevo la limpieza
    }
    if (report.v1_rules === null || report.v1_rules === undefined) return;
    const extra = Number(report.v1_rules) - DISTINCT_RULES;
    if (!(extra > 0)) { st.left = 0; st.passes = 0; return; } // sin repetidas: un reinicio futuro puede volver a limpiar
    if (st.left === 0 && st.passes < MAX_PASSES) {
      st.left = Math.ceil(extra / BATCH) + 1;
      st.passes += 1;
      log(`[Disco] ${extra} reglas v1 repetidas; limpieza en ${st.left} tandas, pasada ${st.passes}`);
    }
  }

  /** El router acaba de arrancar: conseguir espacio antes de recargar, y empezar de nuevo la limpieza si hace falta. */
  function onReboot() {
    if (!enabled()) return false;
    st.relief = true;
    st.first = true;
    st.left = 0;
    st.passes = 0;
    st.wantReport = false;
    return true;
  }

  /** Lo que toca enviar en este SYNC, o ''. */
  function nextRsc(now = Date.now()) {
    if (!enabled()) return '';
    if (st.relief) {
      const first = st.first;
      st.relief = false;
      st.first = false;
      st.lastReliefAt = now;
      log(`[Disco] revisión del espacio enviada${first ? ' con una primera tanda' : ''}`);
      return buildRelief() + (first ? buildDedupe() : '');
    }
    if (st.left === 0 || now - st.lastBatchAt < BATCH_GAP_MS || now - st.lastReliefAt < RELIEF_SETTLE_MS) return '';
    st.lastBatchAt = now;
    st.left -= 1;
    if (st.left === 0) {
      st.wantReport = true;
      log('[Disco] pasada completa; se confirma con un reporte');
    }
    return buildDedupe((st.left % DISTINCT_RULES) + 1);
  }

  /** true una sola vez al terminar una pasada: conviene pedir ya el reporte de memoria. */
  function takeReportRequest() {
    const want = st.wantReport;
    st.wantReport = false;
    return want;
  }

  /** Resumen para el reporte guardado en Firestore. */
  const summary = () => ({ disk_relief_at: st.lastReliefAt ? new Date(st.lastReliefAt).toISOString() : '', disk_cleanup: st.left ? `pasada ${st.passes}, faltan ${st.left} tandas` : '' });

  return { observe, onReboot, nextRsc, takeReportRequest, summary, _state: st };
}

module.exports = { createDiskRecovery, buildRelief, buildDedupe, DISTINCT_RULES, MIN_SPACE, OLD_BACKUP, BATCH, BATCH_GAP_MS, RELIEF_SETTLE_MS, RELIEF_EVERY_MS, MAX_PASSES };
