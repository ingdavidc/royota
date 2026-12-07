'use strict';

const assert = require('node:assert/strict');
const { lookupKey, lookup } = require('../public/js/commercial-lookup');

assert.equal(lookupKey('voucher', ' ab-12 '), 'AB-12');
assert.equal(lookupKey('reference', 'R-ab:10'), 'R-ab:10');
assert.equal(lookupKey('voucher', 'bad/path'), null);
assert.equal(lookupKey('reference', '../target'), null);
assert.equal(lookupKey('other', 'AB-12'), null);
assert.equal(lookupKey('reference', 'A'.repeat(129)), null);

const calls = [];
const data = {
  'vouchers/AB-12': { status: 'available', plan_name: 'Muestra', phone: 'private' },
  'payment_tx_locks/tx-1': { reference: 'R-ab' },
  'payment_deliveries/R-ab': { transaction_id: 'tx-1', amount_cents: 200000, voucher_code: 'AB-12', status: 'APPROVED', sender_phone: 'private' },
  'payment_tx_locks/tx-2': { reference: 'R-missing' }
};
const get = async (collection, id) => {
  calls.push(collection + '/' + id);
  return data[collection + '/' + id] || null;
};

(async () => {
  assert.deepEqual(await lookup('voucher', '../target', get), { invalid: true });
  assert.deepEqual(calls, []);
  const voucher = await lookup('voucher', 'ab-12', get);
  assert.deepEqual(voucher.rows, [['Ficha', 'AB-12'], ['Plan', 'Muestra'], ['Estado registrado', 'Disponible']]);
  assert.deepEqual(calls.splice(0), ['vouchers/AB-12']);
  assert.equal((await lookup('reference', 'R-ab', get)).rows[1][1], 'tx-1');
  assert.deepEqual(calls.splice(0), ['payment_deliveries/R-ab']);
  const receipt = await lookup('transaction', 'tx-1', get);
  assert.equal(receipt.rows[2][1], 'AB-12');
  assert.equal(JSON.stringify(receipt).includes('private'), false);
  assert.deepEqual(calls.splice(0), ['payment_tx_locks/tx-1', 'payment_deliveries/R-ab']);
  assert.equal((await lookup('transaction', 'tx-2', get)).rows[2][1], 'Entrega sin registro');
  assert.equal(await lookup('reference', 'R-unknown', get), null);
  console.log('OK búsqueda exacta de fichas, referencias y transacciones');
})().catch(error => { console.error(error); process.exitCode = 1; });
