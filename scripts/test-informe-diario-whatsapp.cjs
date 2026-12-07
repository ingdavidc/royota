'use strict';

const assert = require('node:assert/strict');
const { reportDay, enqueueDaily } = require('../src/services/whatsapp-daily-report');
const now = new Date('2026-12-07T12:00:00Z');
assert.equal(reportDay(now), '2026-12-06');
assert.equal(reportDay(new Date('2026-12-07T04:59:59Z')), '2026-12-05');

const rows = [
  { _id: 'sale-1', date: '2026-12-06', amount: 2500, payment_method: 'efectivo', customer_phone: 'private' },
  { _id: 'sale-2', date: '2026-12-06', amount: 3500, payment_method: 'wompi', voucher_code: 'private' },
  { _id: 'sale-3', created_at: '2026-12-07T04:59:59Z', amount: 2000 },
  { _id: 'sale-4', date: '2026-12-07', amount: 1000 },
];

(async () => {
  const calls = [];
  let saved;
  const store = {
    getDoc: async () => saved || null,
    runQuery: async (query) => {
      calls.push(query);
      return calls.length === 1 ? rows.slice(0, 2) : rows.slice(1);
    },
    createDoc: async (collection, entry, id) => { saved = entry; calls.push([collection, id]); },
  };
  assert.equal(await enqueueDaily({ now, target: '573000000000', store }), 'ready');
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[3], ['whatsapp_outbox', 'DAILY_ROYOTA_2026-12-06']);
  assert.equal(saved.sent, false);
  assert.match(saved.message, /Total: 3 ventas.*8\.000/);
  assert.match(saved.message, /Presencial: 1.*2\.500/);
  assert.match(saved.message, /En línea: 1.*3\.500/);
  assert.match(saved.message, /Sin clasificar: 1.*2\.000/);
  assert.equal(saved.message.includes('private'), false);
  assert.equal(saved.message.includes('573000000000'), false);
  assert.equal(await enqueueDaily({ now, target: '573000000000', store }), 'duplicate');
  assert.equal(calls.length, 4);
  assert.equal(await enqueueDaily({ now, maximum: 1, target: '573000000000', store: {
    getDoc: async () => null,
    runQuery: async () => rows,
    createDoc: async () => { assert.fail('No encolar tablas truncadas'); },
  } }), 'limited');
  assert.equal(await enqueueDaily({ now, target: '573000000000', store: {
    getDoc: async () => null, runQuery: async () => [],
    createDoc: async () => { throw Object.assign(new Error('duplicate'), { code: 'PRECONDITION_FAILED' }); },
  } }), 'duplicate');
  console.log('OK informe agregado, horario de Colombia y cola idempotente');
})().catch((error) => {console.error(error); process.exitCode = 1;});
