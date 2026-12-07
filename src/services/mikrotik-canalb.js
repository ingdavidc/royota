'use strict';
/**
 * Canal B v2 — instalación remota por Cloud SYNC (sin Winbox), habilitación, retirada y firma de órdenes.
 * Todo desarmado por defecto: requiere ENABLE_CANALB_INSTALL=true y armar con el secreto (solo en memoria; nunca se persiste).
 * El router confirma ("ok") solo tras releer y verificar lo instalado. No toca DHCP, rutas, NAT, interfaces, fichas ni ventas.
 */
const crypto = require('node:crypto');
const { escapeRouterOsString: esc } = require('./mikrotik-sync-recovery');
const script = require('./mikrotik-canalb-script');
const { buildPaymentAccessRollback } = require('./mikrotik-payment-access');

const STATES = ['ok', 'failed', 'enabled', 'removed'];
const RESEND_MS = 60_000;
const MAX_ATTEMPTS = 5;
const DEFAULT_URL = 'https://royota.dctelematica.com/recovery/cmd.rsc';

let mode = null; // 'install' | 'enable' | 'remove'
let pending = null; // { secret, url, interval, latido, ackBase }
let state = 'idle';
let attempts = 0;
let lastSent = 0;
let lastAckAt = 0;
let lastOrder = null; // { id, estado, accion, at }

const canalbEnabled = () => process.env.ENABLE_CANALB_INSTALL === 'true';
const canalbStatus = () => ({ mode, state, attempts, armed: Boolean(mode), lastAck: lastAckAt ? new Date(lastAckAt).toISOString() : null, lastOrder });

function validSecret(s) { return /^[A-Za-z0-9]{32,128}$/.test(String(s || '')); }
function validToken(t) { return /^[A-Za-z0-9._~+/=-]{8,256}$/.test(String(t || '')); }

function armCanalB(kind, opts = {}) {
  if (!['install', 'enable', 'remove'].includes(kind)) throw new Error('modo inválido');
  if (kind === 'install') {
    if (!validSecret(opts.secret)) throw new Error('secreto inválido (32–128 caracteres alfanuméricos)');
    const url = opts.url || DEFAULT_URL;
    if (!/^https:\/\/[^"\s\\$?]+$/.test(url)) throw new Error('url inválida');
    if (opts.latido && !/^https:\/\/[^"\s\\$?]+$/.test(opts.latido)) throw new Error('latido inválido');
    if (!/^\d+[smh]$/.test(opts.interval || '10m')) throw new Error('intervalo inválido');
    pending = { secret: opts.secret, url, interval: opts.interval || '10m', latido: opts.latido || '', ackBase: opts.ackBase || '' };
  } else pending = {};
  mode = kind; state = 'pending'; attempts = 0; lastSent = 0;
}
function disarmCanalB() { mode = null; pending = null; }
function acknowledgeCanalB(s) {
  if (!STATES.includes(s)) return;
  state = s; lastAckAt = Date.now(); disarmCanalB();
}
function acknowledgeOrder(raw) {
  const m = /^(\d{1,16})-(completada|fallida)-([a-z0-9-]{1,30})$/.exec(String(raw || ''));
  if (m) lastOrder = { id: m[1], estado: m[2], accion: m[3], at: new Date().toISOString() };
}
function canalbDue() {
  if (!canalbEnabled() || !mode) return false;
  if (attempts >= MAX_ATTEMPTS) { state = 'failed'; disarmCanalB(); return false; }
  if (Date.now() - lastSent < RESEND_MS) return false;
  lastSent = Date.now(); attempts += 1;
  return true;
}

function ack(ackUrl, token, varName) {
  const sep = ackUrl.includes('?') ? '&' : '?';
  const hdr = token ? ` http-header-field="X-Sync-Token:${token}"` : '';
  return `:do { /tool fetch url=("${ackUrl}${sep}canalb=" . $${varName})${hdr} check-certificate=yes output=none } on-error={}`;
}

/** Script local de reversión del filtro de pago (sin ACK): lo ejecuta la acción `revertir-pago`. */
function pagoUndoSource() {
  return buildPaymentAccessRollback('', '').split('\n').filter((l) => !l.includes('/tool fetch')).join('\n');
}

const upsert = (name, policy, srcExpr, extra = '') =>
  `:if ([:len [/system script find where name="${name}"]] = 0) do={ /system script add name="${name}" policy=${policy} ${extra} source=${srcExpr} } else={ /system script set [find where name="${name}"] policy=${policy} ${extra} source=${srcExpr} }`;
// Crea con política básica y luego intenta ampliarla (policy,ftp): el texto del script se envía UNA sola vez.
const upsertFull = (name, src) =>
  `${upsert(name, 'read,write,test', `"${esc(src)}"`)}
    :do { /system script set [find where name="${name}"] policy=read,write,test,policy,ftp } on-error={}`;

function buildCanalBInstall(ackUrl, syncToken, { secret, url, interval, latido, ackBase }) {
  if (!validToken(syncToken)) throw new Error('token de sincronización incompatible');
  if (!validSecret(secret)) throw new Error('secreto inválido');
  const main = script.mainScript({ url, latido, ackUrl: ackBase ? `${ackBase}${ackBase.includes('?') ? '&' : '?'}` : '' });
  const L = [];
  L.push(':do {');
  L.push('  :local cbState "failed"');
  L.push('  :do {');
  L.push('    :if ([:len [/system script find where name="sync-cloud-vouchers"]] != 1) do={ :error "sin script A" }');
  L.push('    :local len0 [:len [/system script get [find where name="sync-cloud-vouchers"] source]]');
  L.push(`    ${upsert('royota-canal-b-token', 'read,write,test', `"${esc(syncToken)}"`)}`);
  L.push(`    ${upsert('royota-canal-b-secreto', 'read,write,test', `"${esc(secret)}"`)}`);
  // El registro de órdenes SOBREVIVE a reinstalaciones (anti-repetición): solo se crea si no existe.
  L.push('    :if ([:len [/system script find where name="royota-canal-b-id"]] = 0) do={ /system script add name="royota-canal-b-id" policy=read,write,test source="0|completada|0" }');
  L.push(`    ${upsert('royota-pago-undo', 'read,write,test', `"${esc(pagoUndoSource())}"`)}`);
  L.push(`    ${upsertFull('royota-canal-b-respaldar', script.RESPALDAR)}`);
  L.push(`    ${upsertFull('royota-canal-b-restaurar', script.RESTAURAR)}`);
  L.push(`    ${upsertFull('royota-canal-b', main)}`);
  L.push('    :global royotaCbRes; :set royotaCbRes "pend"');
  L.push('    :do { /system script run "royota-canal-b-respaldar" } on-error={}');
  L.push('    :if ($royotaCbRes != "ok") do={ :error "respaldo no creado" }');
  L.push('    :if ([:len [/system scheduler find where name="royota-canal-b"]] = 0) do={');
  L.push(`      :do { /system scheduler add name="royota-canal-b" interval=${interval} start-time=startup policy=read,write,test,policy,ftp on-event="/system script run royota-canal-b;" disabled=yes } on-error={ /system scheduler add name="royota-canal-b" interval=${interval} start-time=startup policy=read,write,test on-event="/system script run royota-canal-b;" disabled=yes }`);
  L.push('    } else={ /system scheduler set [find where name="royota-canal-b"] on-event="/system script run royota-canal-b;" disabled=yes }');
  // Verificación real: lee de vuelta cada pieza.
  L.push('    :local good true');
  for (const n of ['royota-canal-b', 'royota-canal-b-respaldar', 'royota-canal-b-restaurar', 'royota-canal-b-token', 'royota-canal-b-secreto', 'royota-canal-b-id', 'royota-canal-b-respaldo-sync', 'royota-canal-b-respaldo-sched', 'royota-canal-b-respaldo-schedev', 'royota-pago-undo']) {
    L.push(`    :if ([:len [/system script find where name="${n}"]] != 1) do={ :set good false }`);
  }
  L.push('    :if ([:len [/system scheduler find where name="royota-canal-b"]] != 1) do={ :set good false }');
  L.push('    :local bkSrc [/system script get [find where name="royota-canal-b-respaldo-sync"] source]');
  L.push('    :local tk [/system script get [find where name="royota-canal-b-token"] source]');
  L.push('    :if (([:typeof [:find $bkSrc "@@TOKEN@@"]] != "num") || ([:typeof [:find $bkSrc $tk]] = "num")) do={ :set good false }');
  L.push('    :if ([:len [/system script get [find where name="sync-cloud-vouchers"] source]] != $len0) do={ :set good false }');
  L.push('    :if ($good) do={ :set cbState "ok" }');
  L.push('  } on-error={}');
  L.push(`  ${ack(ackUrl, syncToken, 'cbState')}`);
  L.push('} on-error={}');
  return L.join('\n');
}

function buildCanalBEnable(ackUrl, token) {
  return [
    ':do {',
    '  :local cbState "failed"',
    '  :do {',
    '    :if ([:len [/system script find where name="royota-canal-b"]] != 1) do={ :error "canal B no instalado" }',
    '    /system scheduler set [find where name="royota-canal-b"] disabled=no',
    '    :if ([:len [/system scheduler find where name="royota-canal-b" and disabled=no]] = 1) do={ :set cbState "enabled" }',
    '  } on-error={}',
    `  ${ack(ackUrl, token, 'cbState')}`,
    '} on-error={}',
  ].join('\n');
}

function buildCanalBRemove(ackUrl, token) {
  return [
    ':do {',
    '  :local cbState "failed"',
    '  :do {',
    '    :do { /system scheduler remove [find where name="royota-canal-b"] } on-error={}',
    '    :do { /system script remove [find where name~"^royota-canal-b"] } on-error={}',
    '    :do { /system script remove [find where name="royota-pago-undo"] } on-error={}',
    '    :if (([:len [/system scheduler find where name="royota-canal-b"]] = 0) && ([:len [/system script find where name~"^royota-canal-b"]] = 0)) do={ :set cbState "removed" }',
    '  } on-error={}',
    `  ${ack(ackUrl, token, 'cbState')}`,
    '} on-error={}',
  ].join('\n');
}

/** RSC a añadir en esta respuesta de SYNC ('' si no toca). */
function canalbDispatch(ackUrl, token) {
  if (!canalbDue()) return '';
  if (mode === 'install') return buildCanalBInstall(ackUrl, token, pending) + '\n';
  if (mode === 'enable') return buildCanalBEnable(ackUrl, token) + '\n';
  if (mode === 'remove') return buildCanalBRemove(ackUrl, token) + '\n';
  return '';
}

// ── Firma de órdenes (PC del propietario / asistente / pruebas) ───────────────────────────
function signOrder(secret, id, acc, arg = '') {
  return crypto.createHash('sha512').update(`${secret}|${id}|${acc}|${arg}|${secret}`).digest('hex');
}
function orderLine(secret, id, acc, arg = '') {
  if (!script.ACTIONS.includes(acc)) throw new Error('acción no permitida: ' + acc);
  if (!/^[1-9]\d{0,15}$/.test(String(id))) throw new Error('id inválido');
  if (acc === 'fijar-token' ? !validToken(arg) : arg) throw new Error('argumento inválido para ' + acc);
  return `# ROYOTA-RECOVERY id=${id} acc=${acc} sig=${signOrder(secret, id, acc, arg)}${arg ? ' arg=' + arg : ''}\n`;
}

module.exports = {
  canalbEnabled, canalbStatus, armCanalB, disarmCanalB, acknowledgeCanalB, acknowledgeOrder, canalbDispatch,
  buildCanalBInstall, buildCanalBEnable, buildCanalBRemove, orderLine, signOrder, validSecret, validToken,
  pagoUndoSource, STATES, DEFAULT_URL,
};
