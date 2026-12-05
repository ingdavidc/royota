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

console.log('OK firestore.rules Fase A en Emulator');
