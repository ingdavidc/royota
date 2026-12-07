'use strict';

const assert = require('node:assert/strict');
const { summarize } = require('../public/js/voucher-inventory');

const now = Date.parse('2026-12-07T15:00:00Z');
const stock = (total, plans) => ({ total, plans, readAt: now });
const sale = (date, payment_method = 'efectivo') => ({ date, payment_method, amount: 2000 });

assert.equal(summarize(null, [], now), null);
assert.equal(summarize(stock('0'), [], now), null);
assert.equal(summarize(stock(-1), [], now), null);
assert.equal(summarize({ ...stock(20), readAt: null }, [], now), null);
assert.equal(summarize(stock(0), [], now + 5 * 60000), null);
assert.equal(summarize(stock(0), [], now - 1), null);
assert.equal(summarize(stock(0), [], now).level, 'out');
assert.equal(summarize(stock(48), [], now).level, 'low');
assert.equal(summarize(stock(49), [], now).level, 'ok');
assert.equal(summarize(stock(20), [], now).restock, 76);

const days = ['2026-11-23', '2026-12-03', '2026-12-06'];
const history = [
  ...days.flatMap(day => [sale(day), sale(day)]),
  sale('2026-12-07'), sale('2026-11-22'), sale('2026-12-03', 'wompi'),
  sale('2026-12-06', 'activacion_portal'), { ...sale('2026-12-06'), amount: 0 }, null
];
assert.equal(summarize(stock(32), history, now).demand, 3);
assert.equal(summarize(stock(32), history, now).restock, 19);
assert.equal(summarize(stock(32), history.slice(1, 5), now).demand, null);
assert.equal(summarize(stock(52), days.flatMap(day => Array.from({ length: 40 }, () => sale(day))), now).level, 'low');

assert.deepEqual(summarize(stock(80, [
  { name: 'Plan amplio', total: 50 }, { name: 'Plan bajo', total: 12 }, { name: 'Sin stock anterior', total: 0 }
]), history, now).plans, [
  { name: 'Plan bajo', total: 12, low: true }, { name: 'Plan amplio', total: 50, low: false }
]);
assert.deepEqual(summarize(stock(10, [{ name: 'Inconsistente', total: 11 }]), [], now).plans, []);
console.log('OK inventario de fichas y alertas');
