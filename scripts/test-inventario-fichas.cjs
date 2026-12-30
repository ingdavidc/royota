'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const salesHistory = require('../public/js/sales-history');
const { summarize } = require('../public/js/voucher-inventory');

const now = Date.parse('2026-12-07T15:00:00Z');
const stock = (total, plans = total ? [{ name: 'Plan', total, bot: 0 }] : []) => ({ total, plans, readAt: now });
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
assert.equal(summarize(stock(32), history, now).demand, 4);
assert.equal(summarize(stock(32), history, now).restock, 20);
assert.equal(summarize(stock(32), history.slice(1, 5), now).demand, null);
assert.equal(summarize(stock(52), days.flatMap(day => Array.from({ length: 40 }, () => sale(day))), now).level, 'low');

assert.deepEqual(summarize(stock(67, [
  { name: 'Plan amplio', total: 50, bot: 5 }, { name: 'Plan bajo', total: 17, bot: 5 },
  { name: 'Sin stock anterior', total: 0, bot: 0 }
]), history, now).plans, [
  { name: 'Plan amplio', physical: 45, bot: 5, low: false },
  { name: 'Plan bajo', physical: 12, bot: 5, low: true }
]);
assert.equal(summarize(stock(53, [{ name: 'Plan', total: 53, bot: 5 }]), [], now).level, 'low');
assert.equal(summarize(stock(5, [{ name: 'Solo en línea', total: 5, bot: 5 }]), [], now).level, 'out');
assert.equal(summarize(stock(10, [{ name: 'Inconsistente', total: 11, bot: 5 }]), [], now), null);
assert.equal(summarize(stock(10, [{ name: 'Incompleto', total: 10 }]), [], now), null);
assert.equal(summarize(stock(10, [{ name: 'Incompleto', total: 9, bot: 5 }]), [], now), null);
assert.equal(summarize(stock(10, [{ name: 'Inconsistente', total: 10, bot: 11 }]), [], now), null);

async function verifyDashboard() {
  const planNamesAndStock = [
    ['1 Dia Basico', 50], ['1 Dia Premium', 52], ['1 Hora Basico', 115],
    ['1 Hora Premium', 52], ['5 Horas Basico', 93], ['5 Horas Premium', 52]
  ];
  const vouchers = planNamesAndStock.flatMap(([name, total], index) => {
    const primary = { plan_id: `plan-${index}`, plan_name: name, status: 'available' };
    const alternate = { ...primary, plan_id: `otro-plan-${index}` };
    return [
      ...Array.from({ length: total - 5 }, () => primary),
      ...Array.from({ length: 5 }, () => ({ ...primary, pool_type: 'bot_pool' })),
      { ...alternate, batch_id: 'BOT-POOL' },
      { ...alternate, code: 'WSP-CODIGO' },
      { ...alternate, documentId: 'WSP-ID' },
      ...Array.from({ length: 2 }, () => ({ ...alternate, pool_type: 'bot_pool' })),
      { ...alternate, pool_type: 'bot_pool', status: 'sold' }
    ];
  });
  const window = { salesHistory };
  let escucha;
  const firestore = {
    collection(name) {
      assert.equal(name, 'vouchers', 'el inventario solo lee fichas');
      return {
        where: (campo, op, valor) => ({
          onSnapshot(opciones, entrega, falla) {
            const docs = vouchers.filter((v) => op === '==' && v[campo] === valor).map((v) => ({ id: v.documentId || 'FICHA', data: () => v }));
            escucha = { opciones, falla, entrega: (fromCache) => entrega({ forEach: (f) => (fromCache ? [] : docs).forEach(f), metadata: { fromCache } }) };
          }
        })
      };
    }
  };
  const read = (file) => fs.readFileSync(require.resolve(`../public/js/${file}`), 'utf8');
  vm.runInNewContext(read('firebase-db.js'), { window, firebase: { apps: [{}], firestore: () => firestore } });
  const recibido = [];
  window.firebaseDb.onAvailableStockChange((stock) => recibido.push(stock));
  assert.equal(escucha.opciones.includeMetadataChanges, true);
  // Sin conexión o sin cuota, la escucha entrega una lista vacía desde la memoria: no es «cero fichas», es «sin lectura».
  escucha.entrega(true); escucha.falla(new Error('Quota exceeded.'));
  assert.deepEqual(recibido.splice(0), [null, null]);
  escucha.entrega(false);
  const data = { vouchers: recibido[0] };
  assert.equal(data.vouchers.available, 444);
  assert.equal(data.vouchers.available_by_plan.length, 12);

  const stockSummary = summarize(stock(data.vouchers.available, data.vouchers.available_by_plan), [], now);
  assert.equal(stockSummary.physical, 384);
  assert.equal(stockSummary.bot, 60);
  assert.equal(stockSummary.level, 'ok');
  assert.equal(stockSummary.plans.length, 6);
  for (const [name, total] of planNamesAndStock) {
    assert.deepEqual(stockSummary.plans.find((plan) => plan.name === name), {
      name, physical: total - 5, bot: 10, low: false
    });
  }

  function createElement() {
    return {
      children: [],
      appendChild(element) { this.children.push(element); },
      get lastElementChild() { return this.children.at(-1); }
    };
  }
  const elements = Object.fromEntries(['invStatus', 'invEstimate', 'invTable', 'invRows'].map((id) => [id, createElement()]));
  const document = { getElementById: (id) => elements[id], createElement };
  vm.runInNewContext(read('voucher-inventory.js'), { window, document, clearTimeout() {}, setTimeout() {} });
  window.voucherInventory.setStock(data.vouchers.available, data.vouchers.available_by_plan);
  assert.match(elements.invStatus.textContent, /384 .*60 del bot/);
  assert.match(elements.invEstimate.textContent, /48 fichas físicas o menos/);
  assert.equal(elements.invTable.hidden, false);
  assert.equal(elements.invRows.children.length, 6);
  assert.deepEqual(elements.invRows.children[0].children.map((cell) => cell.textContent), [
    '1 Hora Basico', '110', '10', 'Disponible'
  ]);
  assert.deepEqual(elements.invRows.children.map((row) => row.children[0].textContent), [
    '1 Hora Basico', '1 Hora Premium', '5 Horas Basico', '5 Horas Premium', '1 Dia Basico', '1 Dia Premium'
  ]);
  window.voucherInventory.setStock(444);
  assert.match(elements.invStatus.textContent, /444/);
  assert.match(elements.invEstimate.textContent, /Desglose por canal no disponible/);
  assert.equal(elements.invTable.hidden, true);
}

// Con planes repetidos, el filtro muestra cada nombre una vez y reúne las fichas de todos ellos.
async function verifyPlanFilter() {
  const plans = [
    { id: '1-hora-basico', name: '1 Hora Basico' }, { id: '1-hora-premium', name: '1 Hora Premium' },
    { id: 'abc', name: '1 Hora Basico' }, { id: 'xyz', name: '5 Horas Basico' }
  ];
  const docs = [
    ...Array.from({ length: 147 }, (_, i) => ({ code: `F${i}`, plan_id: 'abc', plan_name: '1 Hora Basico' })),
    { code: 'WSP-1', plan_id: 1, plan_name: '1 Hora Basico' },
    { code: 'WSP-2', plan_id: '1-hora-basico', plan_name: 'Nombre anterior' },
    { code: 'P1', plan_id: '1-hora-premium', plan_name: '1 Hora Premium' },
    { code: 'Q1', plan_id: 'xyz', plan_name: '5 Horas Basico' }
  ].map((v) => ({ ...v, status: 'available' }));
  const read = (file) => fs.readFileSync(require.resolve(`../public/js/${file}`), 'utf8');
  const query = { where: () => query, limit: () => query, get: async () => ({ forEach: (f) => docs.forEach((v) => f({ id: v.code, data: () => v })) }) };
  const select = {
    options: [{ value: '', textContent: 'Todos los planes' }], selectedIndex: 0,
    remove(i) { this.options.splice(i, 1); }, appendChild(option) { this.options.push(option); },
    get value() { return this.options[this.selectedIndex].value; }
  };
  const fields = { fPlan: select, fStatus: { value: 'available' }, fSearch: { value: '' } };
  const shown = [];
  const context = vm.createContext({
    window: {}, firebase: { apps: [{}], firestore: () => ({ collection: () => query }) },
    document: { getElementById: (id) => fields[id], createElement: () => ({}) },
    startAdminRealtimeListeners() {}, renderVoucherListResult: (r) => shown.push(r), toast: (m) => assert.fail(m),
    _liveUsedVouchers: null, _vPage: 1
  });
  vm.runInContext(read('firebase-db.js'), context);
  const admin = read('admin.js').replace(/\r\n/g, '\n');
  for (const name of ['loadVouchers', 'loadPlanFilterDropdown']) {
    vm.runInContext(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, 'm').exec(admin)[0], context);
  }
  context.apiFetch = async (method, url) => (url === '/api/plans' ? plans
    : context.window.firebaseDb.getVouchers(Object.fromEntries(new URL(url, 'http://x').searchParams)));
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 2; i++) { context.loadPlanFilterDropdown(); await settle(); }
  assert.deepEqual(select.options.map((o) => o.textContent), ['Todos los planes', '1 Hora Basico', '1 Hora Premium', '5 Horas Basico']);

  const totals = [];
  for (let i = 0; i < 4; i++) { select.selectedIndex = i; context.loadVouchers(1); await settle(); totals.push(shown.pop().total); }
  assert.deepEqual(totals, [151, 149, 1, 1]);

  // Las usadas salen de la memoria del panel, con el mismo criterio.
  fields.fStatus.value = 'expired';
  context._liveUsedVouchers = docs.map((v) => ({ ...v, status: 'expired' }));
  select.selectedIndex = 1; context.loadVouchers(1);
  assert.equal(shown.pop().total, 149);
}

// El historial de lotes cuenta las fichas reales: el lote guardado no se actualiza al usarlas.
function verifyBatches() {
  const read = (file) => fs.readFileSync(require.resolve(`../public/js/${file}`), 'utf8');
  const admin = read('admin.js').replace(/\r\n/g, '\n');
  let entrega;
  const window = {};
  vm.runInNewContext(read('firebase-db.js'), { window, firebase: { apps: [{}], firestore: () => ({ collection: () => ({ where: () => ({ onSnapshot: (o, f) => { entrega = f; } }) }) }) } });
  let stock;
  window.firebaseDb.onAvailableStockChange((s) => { stock = s; });
  const fichas = [...Array(3).fill('viejo'), ...Array(48).fill('nuevo')].map((batch_id) => ({ batch_id, plan_name: '1 Hora Basico', status: 'available' }));
  entrega({ metadata: { fromCache: false }, forEach: (f) => fichas.forEach((v, i) => f({ id: 'F' + i, data: () => v })) });

  const body = { rows: [], set innerHTML(v) { this.rows = []; }, insertRow() { const row = []; this.rows.push(row); return { insertCell() { const c = { appendChild() {} }; row.push(c); return c; } }; } };
  const context = vm.createContext({ window, document: { getElementById: () => body, createElement: () => ({ addEventListener() {} }) }, _batches: null, _liveStock: null, _liveUsedVouchers: null });
  for (const name of ['td', 'el', 'fmtDate', 'renderBatches']) vm.runInContext(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, 'm').exec(admin)[0], context);
  const cantidades = () => { context.renderBatches(); return body.rows.map((row) => row.slice(3, 7).map((c) => String(c.textContent))); };

  assert.deepEqual(cantidades(), [], 'sin lotes leídos no dibuja nada');
  context._batches = [{ id: 'nuevo', quantity: 48, vouchers_available: 48 }, { id: 'viejo', quantity: 96, vouchers_available: 96 }];
  assert.deepEqual(cantidades(), [['—', '—', '—', '—'], ['—', '—', '—', '—']], 'sin lectura no inventa cantidades');
  context._liveStock = stock;
  context._liveUsedVouchers = [...Array(90).fill('expired'), 'active', 'sold'].map((status) => ({ batch_id: 'viejo', status }));
  assert.deepEqual(cantidades(), [['48', '0', '0', '0'], ['3', '1', '1', '90']]);
}

verifyDashboard().then(verifyPlanFilter).then(verifyBatches).then(() => console.log('OK inventario de fichas y alertas')).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
