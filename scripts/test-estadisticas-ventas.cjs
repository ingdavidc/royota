// Comparación mensual y estadísticas por plan y medio de pago (lógica pura). node scripts/test-estadisticas-ventas.cjs
const assert = require('node:assert/strict');
const s = require('../public/js/sales-stats.js');

const ventas = [
  { amount: 1000, date: '2026-09-10', plan_name: '1 hora', payment_method: 'efectivo' },
  { amount: 3000, date: '2026-11-05', plan_name: 'Día', payment_method: 'wompi' },
  { amount: 1000, created_at: '2026-12-01T04:00:00Z', plan_name: '1 hora', payment_method: 'efectivo' }, // 30 nov en Colombia
  { amount: 2000, date: '2026-12-02', plan_name: '1 hora' },
  { amount: 500 },
];
const antes = JSON.stringify(ventas);
const m = s.porMes(ventas, '2027-01');
assert.deepEqual(m.map((r) => r.mes), ['2027-01', '2026-12', '2026-11', '2026-10', '2026-09']);
assert.deepEqual(m.map((r) => r.total), [0, 2000, 4000, 0, 1000]);
assert.deepEqual(m.map((r) => r.diferencia), [-2000, -2000, 4000, -1000, null]);
assert.deepEqual(m.map((r) => r.variacion), [-100, -50, null, -100, null]);
assert.equal(m[0].enCurso, true);
assert.deepEqual(s.porMes([], '2027-01'), []);

const plan = s.agrupar(ventas, 'plan');
assert.deepEqual(plan.map((r) => [r.nombre, r.cantidad, r.total]), [['1 hora', 3, 4000], ['Día', 1, 3000], ['Sin dato', 1, 500]]);
assert.equal(plan[0].parte, 53.3);
const pago = s.agrupar(ventas, 'metodo');
assert.deepEqual(pago.map((r) => [r.nombre, r.total]), [['Wompi', 3000], ['Sin dato', 2500], ['Efectivo', 2000]]);
assert.equal(pago.reduce((n, r) => n + r.total, 0), 7500);
assert.deepEqual(s.agrupar([{ amount: 1, payment_method: 'cash' }, { amount: 2, payment_method: 'efectivo' }, { amount: 4, payment_method: 'wompi_nequi' }], 'metodo').map((r) => [r.nombre, r.total]),
  [['Wompi Nequi', 4], ['Efectivo', 3]]);
assert.equal(JSON.stringify(ventas), antes, 'no modifica los registros');
console.log('OK estadísticas de ventas');
