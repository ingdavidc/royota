// Exportación a Excel del período (lógica pura). node scripts/test-exportar-ventas.cjs [archivo-de-muestra.xlsx]
const assert = require('node:assert/strict');
const h = require('../public/js/sales-history.js');
const x = require('../public/js/sales-export.js');

const ventas = [
  { amount: 5000, created_at: '2026-12-07T20:15:00.000Z', voucher_code: 'DEMO0002', plan_name: 'Plan <Día> & Noche', payment_method: 'efectivo', customer_phone: '3000000000', notes: 'Venta automática (3000000000)' },
  { amount: '1000', created_at: '2026-12-01T04:30:00.000Z', date: '2026-11-30', voucher_code: '=1+1', plan_id: '3', payment_method: 'activacion_portal' },
  { amount: 2000 },
];
const antes = JSON.stringify(ventas);
const f = x.filas(ventas);
assert.deepEqual(f.map((r) => r.valor), [2000, 1000, 5000]);
assert.equal(f[1].dia, '2026-11-30');
assert.equal(Math.round(f[1].hora * 1440), 23 * 60 + 30); // 23:30 Colombia
assert.equal(Math.round(f[2].hora * 1440), 15 * 60 + 15);
assert.equal(f[1].plan, 'Plan 3');
assert.equal(f[2].metodo, 'Efectivo');
assert.deepEqual(f.map((r) => r.canal), ['Sin clasificar', 'Sin clasificar', 'Presencial']);

const nov = h.filtrar(ventas, h.rango('elegir_mes', { anio: '2026', mes: '11' }));
assert.equal(nov.length, 1);
assert.equal(x.nombre({ desde: '', hasta: '' }), 'ventas-royota-todo-el-historial.xlsx');
assert.equal(x.nombre({ desde: '2026-11-01', hasta: '2026-11-30' }), 'ventas-royota-2026-11-01_a_2026-11-30.xlsx');

const bytes = x.xlsx(ventas, 'Período: prueba');
const txt = Buffer.from(bytes).toString('utf8');
assert.ok(txt.startsWith('PK') && txt.includes('Plan &lt;Día&gt; &amp; Noche'));
assert.ok(!txt.includes('3000000000'), 'sin teléfonos');
assert.ok(!txt.includes('<f>'), 'sin fórmulas');
assert.ok(txt.includes('Canal comercial') && txt.includes('Sin clasificar') && txt.includes('Presencial'));
const dic = h.rango('elegir_mes', { anio: '2026', mes: '12' });
const dicPresencial = h.filtrar(ventas, dic, 'presencial');
const filtrado = Buffer.from(x.xlsx(dicPresencial, 'Período: diciembre · Canal: Presencial')).toString('utf8');
assert.equal(dicPresencial.length, 1);
assert.ok(filtrado.includes('DEMO0002') && !filtrado.includes('=1+1') && !filtrado.includes('Sin clasificar'));
assert.ok(filtrado.includes('<v>5000</v>'));
assert.equal(x.nombre(dic, 'en_linea'), 'ventas-royota-2026-12-01_a_2026-12-31-en-linea.xlsx');
assert.equal(JSON.stringify(ventas), antes, 'no modifica los registros');
if (process.argv[2]) require('node:fs').writeFileSync(process.argv[2], bytes);
console.log('OK exportación a Excel');
