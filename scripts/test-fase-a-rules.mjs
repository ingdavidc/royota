/**
 * firestore.rules de Fase A (frontend heredado). Solo Firebase Emulator:
 *   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-fase-a-rules.mjs"
 */
import assert from 'node:assert/strict';

const HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
const PROJECT = 'demo-royota-lab';
const BASE = `http://${HOST}/v1/projects/${PROJECT}/databases/(default)/documents`;

function jwt(uid) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ iss: `https://securetoken.google.com/${PROJECT}`, aud: PROJECT, iat: now, auth_time: now, exp: now + 3600, sub: uid, user_id: uid })}.`;
}

async function req(method, path, token, fields) {
  const mask = fields ? `?${Object.keys(fields).map((k) => `updateMask.fieldPaths=${k}`).join('&')}` : '';
  const res = await fetch(`${BASE}${path}${mask}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: fields ? JSON.stringify({ fields }) : undefined,
  });
  return res.status;
}

const str = (v) => ({ stringValue: v });
const admin = jwt('2yDqpc64kwQt92PqGOBefC38zA92');
const stranger = jwt('stranger-123');

const closed = ['/admins/admin', '/admins/admin/sub/x', '/baileys_auth/creds', '/baileys_auth/creds/sub/x', '/baileys_auth_bundle/main'];
// Colecciones que usa el panel actual (public/ y docs/) y colecciones operativas.
const adminOnly = ['/telemetry/mikrotik', '/sales/s1', '/ip_bindings/b1', '/complaints/c1', '/whatsapp_outbox/o1',
  '/voucher_batches/l1', '/mikrotik_queue/q1', '/sync_batches/s1', '/payment_deliveries/d1', '/payment_pass_pool/p1', '/admin_audit_log/a1'];
const publicRead = ['/plans/p1', '/settings/general', '/kiosks/k1', '/vouchers/VCHTEST1', '/wa_trials/AA:BB:CC:DD:EE:FF'];

for (const p of [...closed, ...adminOnly, ...publicRead, '/unknown_col/x']) {
  assert.equal(await req('PATCH', p, 'owner', { status: str('available') }), 200, `sembrar ${p}`);
}
for (const p of [...closed, '/unknown_col/x']) {
  for (const t of [null, stranger, admin]) assert.equal(await req('GET', p, t), 403, `cerrado ${p}`);
  assert.equal(await req('PATCH', p, admin, { status: str('x') }), 403, `sin escritura ${p}`);
}
for (const p of adminOnly) {
  assert.equal(await req('GET', p, null), 403, `anónimo ${p}`);
  assert.equal(await req('GET', p, stranger), 403, `extraño ${p}`);
  assert.equal(await req('GET', p, admin), 200, `admin ${p}`);
}
for (const p of publicRead) assert.equal(await req('GET', p, null), 200, `lectura pública heredada ${p}`);
for (const p of ['/plans/p1', '/settings/general', '/vouchers/VCHTEST1']) {
  assert.equal(await req('PATCH', p, stranger, { name: str('x') }), 403, `extraño no escribe ${p}`);
}
assert.equal(await req('GET', '/vouchers', null), 403, 'sin listado anónimo de fichas');

// Escrituras del panel (administrador) y denegación a anónimos.
for (const p of ['/settings/general', '/plans/p1', '/kiosks/k1', '/sales/s1', '/ip_bindings/b1', '/voucher_batches/l1', '/vouchers/VCHTEST1']) {
  assert.equal(await req('PATCH', p, admin, { note: str('x') }), 200, `admin escribe ${p}`);
}
assert.equal(await req('PATCH', '/settings/general', null, { online_purchase_active: { booleanValue: true } }), 403, 'anónimo no reactiva la compra');
for (const p of ['/whatsapp_payments/w1', '/whatsapp_strikes/w1']) assert.equal(await req('PATCH', p, admin, { a: str('x') }), 403, `solo servidor ${p}`);
for (const p of ['/payment_orders/o1', '/wompi_payment_reviews/r1']) {
  for (const t of [null, stranger]) assert.equal(await req('GET', p, t), 403, `pagos cerrados ${p}`);
}

// Portal heredado: activación anónima (ficha + venta en un mismo commit).
const num = (v) => ({ integerValue: String(v) });
const bool = (v) => ({ booleanValue: v });
const docName = (p) => `projects/${PROJECT}/databases/(default)/documents${p}`;
const write = (p, fields) => ({ update: { name: docName(p), fields }, updateMask: { fieldPaths: Object.keys(fields) } });
async function commit(writes) {
  return (await fetch(`${BASE}:commit`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ writes }) })).status;
}
for (const [c, status] of [['ACT1', 'available'], ['ACT2', 'sold'], ['OLD1', 'expired']]) {
  assert.equal(await req('PATCH', `/vouchers/${c}`, 'owner', { status: str(status), price: num(2000) }), 200);
}
const activation = { status: str('active'), is_sold: bool(true), activated_at: str('2026-12-05T10:00:00Z') };
const sale = (c, amount) => write(`/sales/AUTO_${c}`, { payment_method: str('activacion_portal'), voucher_id: str(c), voucher_code: str(c), amount: num(amount), created_at: str('2026-12-05T10:00:00Z') });
assert.equal(await commit([write('/vouchers/ACT1', activation), sale('ACT1', 1)]), 403, 'precio falsificado');
assert.equal(await commit([write('/vouchers/ACT1', activation), sale('ACT1', 2000)]), 200, 'activación con venta exacta');
assert.equal(await req('PATCH', '/vouchers/ACT2', null, activation), 200, 'activación de ficha vendida');
assert.equal(await req('PATCH', '/vouchers/OLD1', null, activation), 403, 'una expirada no se reactiva');
assert.equal(await req('PATCH', '/vouchers/ACT2', null, { price: num(1) }), 403, 'sin alterar precio');

// Cortesía heredada: máximo 2 intentos diarios sin autodesbloqueo.
const trial = '/wa_trials/11:22:33:44:55:66';
const t = (attempts, unblocked = false) => ({ date: str('2026-12-05'), attempts: num(attempts), unblocked: bool(unblocked) });
assert.equal(await req('PATCH', trial, null, t(1)), 200);
assert.equal(await req('PATCH', trial, null, t(2)), 200);
assert.equal(await req('PATCH', trial, null, t(3)), 403);
assert.equal(await req('PATCH', trial, null, t(1, true)), 403);

console.log('OK firestore.rules Fase A en Emulator (lecturas, panel y portal heredado)');
