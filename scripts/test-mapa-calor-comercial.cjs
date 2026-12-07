'use strict';

const assert = require('node:assert/strict');
const { summarize } = require('../public/js/sales-heatmap');

const { cells, missing, included } = summarize([
  { created_at: '2026-12-07T04:59:59Z', amount: 250 },
  { created_at: '2026-12-07T05:00:00Z', amount: 300 },
  { created_at: '2026-12-07 05:59:59', amount: '200' },
  { created_at: { toDate: () => new Date('2026-12-07T06:05:00Z') }, amount: 100 },
  { created_at: '2026-12-07', date: '2026-12-07', amount: 3000 },
  { date: '2026-12-07', amount: 2000 },
  { created_at: '2026-12-07T11:00:00', amount: 1500 },
  null
]);
assert.equal(cells.length, 24);
assert.equal(cells[0].length, 7);
assert.deepEqual(cells[23][6], { count: 1, amount: 250 });
assert.deepEqual(cells[0][0], { count: 2, amount: 500 });
assert.deepEqual(cells[1][0], { count: 1, amount: 100 });
assert.equal(missing, 4);
assert.equal(included, 4);
console.log('OK mapa de calor comercial y horario de Colombia');
