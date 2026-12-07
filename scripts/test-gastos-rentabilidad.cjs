'use strict';

const assert = require('node:assert/strict');
const { expenseInput, monthRange, summarize } = require('../public/js/finance-ledger');

assert.deepEqual(monthRange('2026-12'), { start: '2026-12-01', end: '2027-01-01' });
assert.equal(monthRange('2026-13'), null);
assert.equal(expenseInput('2026-02-29', 'Insumos', 1000), null);
assert.equal(expenseInput('2028-02-29', 'Insumos', 0), null);
assert.equal(expenseInput('2028-02-29', '   ', 1000), null);
assert.equal(expenseInput('2028-02-29', 'Insumos', 10.25), null);
assert.equal(expenseInput('2028-02-29', ' Insumos ', 1000).concept, 'Insumos');

const sales = [
  { amount: '20000.00', created_at: '2026-12-01T05:00:00Z' },
  { amount: 6000, date: '2026-12-06' },
  { amount: 5000, created_at: '2026-12-01T04:59:59Z' },
  { amount: 8000, date: '2027-01-01' }
];
const expenses = [
  { day: '2026-12-07', concept: 'Insumos', amount: 13000 },
  { day: '2026-12-05', concept: 'Anulado', amount: 3000, voided_at: '2026-12-06T18:00:00Z' }
];
assert.deepEqual(summarize('2026-12', sales, expenses), { revenue: 26000, spent: 13000, net: 13000, margin: 50 });
assert.deepEqual(summarize('2026-12', [], expenses), { revenue: 0, spent: 13000, net: -13000, margin: null });
assert.equal(summarize('2026-12', null, expenses), null);
assert.equal(summarize('2026-12', sales, null), null);
assert.equal(summarize('2026-12', sales, [null]), null);
assert.equal(summarize('2026-12', [{ amount: 'w', date: '2026-12-06' }], expenses), null);
console.log('OK gastos, resultado y margen mensual');

if (process.argv.includes('--emulator')) {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  const project = 'demo-royota-expenses';
  assert.match(host ?? '', /^127\.0\.0\.1:\d+$/);
  const base = 'http://' + host + '/v1/projects/' + project + '/databases/(default)/documents';
  const entryPath = '/operating_expenses/test-expense';
  const document = 'projects/' + project + '/databases/(default)/documents' + entryPath;
  const string = (v) => ({ stringValue: v });
  const integer = (v) => ({ integerValue: String(v) });
  const time = (fieldPath) => ({ fieldPath, setToServerValue: 'REQUEST_TIME' });
  const fields = { day: string('2026-12-07'), concept: string('Insumos'), amount: integer(1000), author: string('test-admin') };
  const create = { update: { name: document, fields }, currentDocument: { exists: false }, updateTransforms: [time('created_at')] };
  const voided = {
    update: { name: document, fields: { voided_by: string('test-admin') } },
    updateMask: { fieldPaths: ['voided_by'] },
    updateTransforms: [time('voided_at')], currentDocument: { exists: true }
  };
  function jwt(uid, claims = {}) {
    const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const token = { iss: 'https://securetoken.google.com/' + project, aud: project, iat: now,
      auth_time: now, exp: now + 3600, sub: uid, user_id: uid, ...claims };
    return b64({ alg: 'none', typ: 'JWT' }) + '.' + b64(token) + '.';
  }
  const admin = jwt('test-admin', { admin: true });
  const stranger = jwt('test-stranger', { admin: false });
  async function req(path, token, method = 'GET', body) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const response = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (response.status >= 500) throw new Error((await response.json()).error?.message || "Emulator error");
    return response.status;
  }
  const commit = (write, token) => req(':commit', token, 'POST', { writes: [write] });
  (async () => {
    assert.equal(await req('/operating_expenses', null), 403);
    assert.equal(await commit(create, stranger), 403);
    assert.equal(await commit({ ...create, update: { name: document, fields: { ...fields, owner: string('unexpected') } } }, admin), 403);
    assert.equal(await commit({ ...create, update: { name: document, fields: { ...fields, amount: integer(0) } } }, admin), 403);
    assert.equal(await commit(create, admin), 200);
    assert.equal(await req(entryPath, null), 403);
    assert.equal(await req(entryPath, stranger), 403);
    assert.equal(await req(entryPath, admin), 200);
    const rewrite = { update: { name: document, fields: { amount: integer(9999) } }, updateMask: { fieldPaths: ['amount'] } };
    assert.equal(await commit(rewrite, admin), 403);
    assert.equal(await req(entryPath, admin, 'DELETE'), 403);
    assert.equal(await commit(voided, stranger), 403);
    assert.equal(await commit(voided, admin), 200);
    assert.equal(await commit(voided, admin), 403);
    console.log('OK reglas del libro de gastos en Firestore Emulator');
  })().catch((error) => { console.error(error); process.exitCode = 1; });
}
