'use strict';
/**
 * Recuperación automática del disco lleno del router (hEX S, 16 MB).
 *
 * Causa: una versión vieja del acceso de pago repitió las mismas 78 reglas "ROYOTA checkout drop v1 N" hasta 20.565.
 * Sin espacio, el router no guarda ningún cambio y cada apagón lo devuelve a esa configuración vieja.
 *
 * Reproducido en CHR 7.25.1 (arranque con el disco en 0 y unas 18.000 reglas repetidas):
 *  - Borrar las repetidas con el disco en 0 no libera espacio, y nada de lo que se cambia queda guardado.
 *  - "/console clear-history" (solo borra la lista de comandos escritos en la terminal) libera unos 260 KB y terminan
 *    los errores "could not save". Lo que falló antes sigue sin guardarse hasta un reinicio ordenado.
 *  - Si el router arranca con ese espacio libre, borrar las repetidas sí queda guardado y se recuperan unos 4 MB.
 *
 * Por eso:
 *  1) Con poco espacio se libera el historial de la consola: según el reporte de memoria (como máximo cada 6 h) y
 *     siempre en el primer SYNC tras un reinicio, antes de recargar nada. El router lo comprueba: con espacio no hace nada.
 *  2) Si el reporte trae reglas v1 repetidas (volvió la configuración vieja), se deja una copia de cada una, por tandas.
 *
 * No reinicia el router, no borra archivos y no toca ninguna otra regla. ENABLE_DISK_RECOVERY=false lo apaga.
 */

const RULE_PREFIX = 'ROYOTA checkout drop v1 ';
const DISTINCT_RULES = 78;
const LOW_SPACE = 64 * 1024;
const RELIEF_EVERY_MS = 6 * 60 * 60_000;
const RELIEF_SETTLE_MS = 60_000; // el router tarda unos segundos en recuperar el espacio antes de poder guardar
const BATCH_GAP_MS = 20_000;
const MAX_PER_BATCH = 400;
const MAX_PASSES = 3;

const enabled = () => String(process.env.ENABLE_DISK_RECOVERY || 'true').toLowerCase() !== 'false';

function buildRelief() {
  return `# ROYOTA disco: con poco espacio, liberar el historial de la consola\n:do { :if ([/system resource get free-hdd-space] < ${LOW_SPACE}) do={ /console clear-history; :delay 3s } } on-error={}\n`;
}

/** Deja la primera copia de la regla N y borra hasta MAX_PER_BATCH repetidas, solo si son de la cadena esperada. */
function buildDedupe(index) {
  const i = Number(index);
  if (!Number.isInteger(i) || i < 1 || i > DISTINCT_RULES) throw new Error('Índice inválido');
  return [
    `# ROYOTA disco: reglas repetidas ${i}/${DISTINCT_RULES}`,
    ':do {',
    `  :local f [/ip firewall filter find where chain="royota-checkout-filter" and dynamic=no and comment="${RULE_PREFIX}${i}"]`,
    `  :if ([:len $f] > 1) do={ /ip firewall filter remove [:pick $f 1 ${MAX_PER_BATCH + 1}] }`,
    '} on-error={}',
  ].join('\n') + '\n';
}

function createDiskRecovery({ log = () => {} } = {}) {
  const st = { relief: false, lastReliefAt: 0, next: 0, passes: 0, lastBatchAt: 0 };

  /** Llamar con cada reporte de memoria válido. */
  function observe(report, now = Date.now()) {
    if (!enabled() || !report) return;
    const free = report.free_hdd;
    if (free !== null && free !== undefined && free < LOW_SPACE && now - st.lastReliefAt >= RELIEF_EVERY_MS) st.relief = true;
    const v1 = Number(report.v1_rules);
    if (Number.isFinite(v1) && v1 > DISTINCT_RULES) {
      if (st.next === 0 && st.passes < MAX_PASSES) {
        st.next = 1;
        st.passes += 1;
        log(`[Disco] ${v1} reglas v1 (deben ser ${DISTINCT_RULES}); limpieza por tandas, pasada ${st.passes}`);
      }
    } else if (report.v1_rules !== null && report.v1_rules !== undefined) {
      st.passes = 0; // ya no hay repetidas: un reinicio futuro puede volver a limpiar
    }
  }

  /** El router acaba de arrancar: revisar el espacio antes de recargar, y empezar de nuevo la limpieza si hace falta. */
  function onReboot() {
    if (!enabled()) return false;
    st.relief = true;
    st.next = 0;
    st.passes = 0;
    return true;
  }

  /** Lo que toca enviar en este SYNC, o ''. */
  function nextRsc(now = Date.now()) {
    if (!enabled()) return '';
    if (st.relief) {
      st.relief = false;
      st.lastReliefAt = now;
      log('[Disco] revisión del espacio enviada (libera el historial de la consola si falta)');
      return buildRelief();
    }
    if (st.next === 0 || now - st.lastBatchAt < BATCH_GAP_MS || now - st.lastReliefAt < RELIEF_SETTLE_MS) return '';
    const rsc = buildDedupe(st.next);
    st.lastBatchAt = now;
    st.next = st.next >= DISTINCT_RULES ? 0 : st.next + 1;
    if (st.next === 0) log('[Disco] pasada completa; se confirma con el próximo reporte');
    return rsc;
  }

  /** Resumen para el reporte guardado en Firestore. */
  const summary = () => ({ disk_relief_at: st.lastReliefAt ? new Date(st.lastReliefAt).toISOString() : '', disk_cleanup: st.next ? `pasada ${st.passes}, regla ${st.next}/${DISTINCT_RULES}` : '' });

  return { observe, onReboot, nextRsc, summary, _state: st };
}

module.exports = { createDiskRecovery, buildRelief, buildDedupe, DISTINCT_RULES, LOW_SPACE, BATCH_GAP_MS, RELIEF_SETTLE_MS, RELIEF_EVERY_MS, MAX_PER_BATCH, MAX_PASSES };
