// Historial de ventas por período (lógica pura, sin Firebase). node scripts/test-historial-ventas.cjs
const assert = require('node:assert/strict');
const h = require('../public/js/sales-history.js');

// 2027-01-01 03:00 UTC = 31 dic 2026, 22:00 en Colombia (jueves).
const ahora = new Date('2027-01-01T03:00:00Z');
const r = (p, o) => h.rango(p, o, ahora);
assert.deepEqual(r('hoy'), { desde: '2026-12-31', hasta: '2026-12-31' });
assert.deepEqual(r('ayer'), { desde: '2026-12-30', hasta: '2026-12-30' });
assert.deepEqual(r('semana'), { desde: '2026-12-28', hasta: '2026-12-31' });
assert.deepEqual(r('mes'), { desde: '2026-12-01', hasta: '2026-12-31' });
assert.deepEqual(r('mes_anterior'), { desde: '2026-11-01', hasta: '2026-11-30' });
assert.deepEqual(h.rango('mes_anterior', {}, new Date('2027-01-15T12:00:00Z')), { desde: '2026-12-01', hasta: '2026-12-31' });
assert.deepEqual(h.rango('semana', {}, new Date('2026-12-06T12:00:00Z')), { desde: '2026-11-30', hasta: '2026-12-06' }); // domingo
assert.deepEqual(r('elegir_mes', { anio: '2028', mes: '2' }), { desde: '2028-02-01', hasta: '2028-02-29' });
assert.deepEqual(r('rango', { desde: '2026-03-05', hasta: '2026-03-05' }), { desde: '2026-03-05', hasta: '2026-03-05' });
assert.equal(r('rango', { desde: '2026-03-06', hasta: '2026-03-05' }), null);
assert.equal(r('rango', { desde: '2026-03-06' }), null);

const ventas = [
  { amount: 1000, date: '2026-12-31' },
  { amount: '2000', created_at: '2027-01-01T04:59:59.000Z' },   // 31 dic 23:59 Colombia
  { amount: 4000, created_at: '2027-01-01T05:00:00.000Z' },     // 1 ene 00:00 Colombia
  { amount: 8000, created_at: '2026-11-15 18:00:00' },          // formato sin zona = UTC
  { amount: 16000, created_at: { toDate: () => new Date('2025-06-10T12:00:00Z') } },
  { amount: 32000 },                                            // sin fecha
];
const antes = JSON.stringify(ventas);
const s = (p, o) => h.resumir(ventas, r(p, o));
assert.deepEqual(s('hoy'), { total: 3000, cantidad: 2, sinFecha: 1 });
assert.deepEqual(s('mes_anterior'), { total: 8000, cantidad: 1, sinFecha: 1 });
assert.deepEqual(s('elegir_mes', { anio: '2025', mes: '6' }), { total: 16000, cantidad: 1, sinFecha: 1 });
assert.deepEqual(s('rango', { desde: '2026-11-15', hasta: '2027-01-01' }), { total: 15000, cantidad: 4, sinFecha: 1 });
assert.deepEqual(s('todo'), { total: 63000, cantidad: 6, sinFecha: 1 });
assert.equal(JSON.stringify(ventas), antes, 'no modifica los registros');
const canales = [
  { amount: 3, payment_method: ' CASH ', date: '2026-12-30' },
  { amount: 7, payment_method: 'breb', seller_id: '42', date: '2026-12-31' },
  { amount: 11, payment_method: ' WOMPI_PSE ', created_at: '2027-01-01T04:59:00Z' },
  { amount: 13, payment_method: 'whatsapp_bot', created_at: '2027-01-01T05:00:00Z' },
  { amount: 17, payment_method: 'breb', date: '2026-12-31' },
  { amount: 19, payment_method: 'activacion_portal', date: '2026-12-31' },
  { amount: 23, payment_method: 'wompi_sandbox', date: '2026-12-31' },
  { amount: 29, payment_method: 'wompi_nequi', seller_id: '7', date: '2026-12-31' },
  { amount: 31, date: '2026-13-01' },
];
assert.deepEqual(canales.map(h.canalDeVenta), [
  'presencial', 'presencial', 'en_linea', 'en_linea', 'sin_clasificar',
  'sin_clasificar', 'sin_clasificar', 'sin_clasificar', 'sin_clasificar',
]);
assert.equal(h.canalDeVenta({ payment_method: 'daviplata' }), 'sin_clasificar');
assert.equal(h.diaDeVenta({ date: '2026-02-30', created_at: '2026-03-01T04:00:00Z' }), '2026-02-28');
assert.equal(r('rango', { desde: '2026-02-30', hasta: '2026-03-05' }), null);
assert.deepEqual(h.resumir(canales, r('hoy'), 'presencial'), { total: 7, cantidad: 1, sinFecha: 0 });
assert.deepEqual(h.resumir(canales, r('hoy'), 'en_linea'), { total: 11, cantidad: 1, sinFecha: 0 });
assert.deepEqual(h.resumir(canales, r('hoy'), 'sin_clasificar'), { total: 88, cantidad: 4, sinFecha: 1 });
assert.equal(h.resumir(canales, r('todo')).cantidad, canales.length);
console.log('OK historial de ventas');
