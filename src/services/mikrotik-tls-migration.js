'use strict';
/**
 * Entrega por Cloud SYNC de la migración TLS (sin Winbox). Desarmado por defecto (ENABLE_TLS_MIGRATION).
 * 1) El SYNC actual importa la migración (comprobación previa, respaldo, vigilante, nuevo código TLS).
 * 2) El código NUEVO descarga por TLS y confirma que importa (prueba que ya existía en el servidor).
 * 3) Solo entonces se envía la confirmación que retira el vigilante. Si algo falla, el router restaura solo en ~3 min.
 */
const { randomBytes } = require('node:crypto');
const recovery = require('./mikrotik-sync-recovery');

const enabled = () => process.env.ENABLE_TLS_MIGRATION === 'true';
let m = null; // { id, probe, state, sent, confirmSentAt, armedAt }
const WINDOW_MS = 10 * 60_000;

function arm({ skipNtp = process.env.TLS_MIGRATION_SKIP_NTP === 'laboratorio' } = {}) {
  m = { id: randomBytes(8).toString('hex'), probe: randomBytes(8).toString('hex'), state: 'pending', sent: false, confirmSentAt: 0, armedAt: Date.now(), skipNtp };
  return { sync_mig_id: m.id, sync_mig_probe: m.probe, sync_mig_expires: String(Date.now() + WINDOW_MS), sync_mig_proved: '0' };
}
function status() {
  if (!m) return { state: 'idle' };
  if (!['ok', 'failed'].includes(m.state) && Date.now() - m.armedAt > WINDOW_MS) m.state = 'unconfirmed';
  return { state: m.state, armedAt: new Date(m.armedAt).toISOString() };
}
function acknowledge(s) { if (m && ['ok', 'failed'].includes(s)) m.state = s; }

/** RSC que debe viajar en esta respuesta de SYNC (o ''). `proved`: el código nuevo ya demostró descargar e importar. */
function nextRsc({ apiUrl, token, proved, fromNewScript }) {
  if (!enabled() || !m || ['ok', 'failed', 'unconfirmed'].includes(status().state)) return '';
  if (!m.sent) {
    m.sent = true; m.state = 'delivered'; // una sola entrega: nunca se repite a ciegas
    return recovery.buildSafeSyncMigrationRsc({ apiUrl, token, migrationId: m.id, probeToken: m.probe, requireNtp: !m.skipNtp });
  }
  if (proved && fromNewScript && Date.now() - m.confirmSentAt > 20_000) {
    m.confirmSentAt = Date.now(); m.state = 'confirming';
    const origin = new URL(apiUrl).origin;
    return recovery.buildSyncRecoveryConfirmRsc(m.id) +
      ':do { /system script run "royota-canal-b-respaldar" } on-error={}\n' +
      `:if ([:len [/system scheduler find where name="royota-sync-watchdog"]] = 0) do={ :do { /tool fetch url="${origin}/api/mikrotik/sync/ack?tls=ok" http-header-field="X-Sync-Token:${token}" check-certificate=yes output=none } on-error={} }\n`;
  }
  return '';
}
const currentId = () => (m ? m.id : '');
module.exports = { enabled, arm, status, acknowledge, nextRsc, currentId };
