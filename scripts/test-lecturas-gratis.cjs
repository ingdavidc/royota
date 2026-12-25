'use strict';
/**
 * Las lecturas de Firestore caben en la cuota gratuita (50.000 por día), aun en un día lleno. El 25-dic-2026 se agotó a las 5:30 p. m.
 *   1) Portal: las visitas usan el servidor, que guarda ajustes, planes y casetas en memoria. Cada visita solo gasta una lectura propia:
 *      los intentos de pago de ese celular.
 *   2) Panel: al abrir lee cada ficha y cada venta una sola vez, y cada cambio posterior cuesta una lectura por documento que cambia.
 *   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-lecturas-gratis.cjs"
 */
const assert = require('node:assert/strict');
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido');
for (const k of ['FIREBASE_SERVICE_ACCOUNT', 'GEMINI_API_KEY', 'WHATSAPP_TOKEN', 'MIKROTIK_PASS']) process.env[k] = ' ';
Object.assign(process.env, {
  NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'demo-royota-lab', DB_PATH: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'royota-lecturas-')), 'f.db'),
  ADMIN_PASS: 'LabAdminPass!2026', JWT_SECRET: 'lecturas-jwt-secret-min-32-characters!', MIKROTIK_SYNC_TOKEN: 'token-router-sync-32-chars-minimum-A', MIKROTIK_CLOUD_SYNC_ONLY: 'true',
});
const lee = (f) => fs.readFileSync(path.join(__dirname, '..', 'docs', f), 'utf8').replace(/\r\n/g, '\n');

async function portal() {
  // El contador del servidor no suma un documento que no existe (celular sin intentos); aquí se cuenta como una lectura.
  const medidor = require('../src/services/firestore-metrics'), anota = medidor.record; let vacias = 0;
  medidor.record = (x) => { if (!x.reads && !x.writes && !x.deletes) vacias++; return anota(x); };
  const express = require('express'), store = require('../src/services/firestore-store'), usadas = () => medidor.snapshot().total.reads + vacias;
  const app = express(); for (const r of ['settings', 'plans', 'kiosks', 'vouchers']) app.use('/api/' + r, require('../src/routes/' + r));
  const srv = http.createServer(app); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  await store.setDoc('/settings/general', { business_name: 'Río Royota', whatsapp_number: '573000000000', online_purchase_active: '1' });
  for (let i = 0; i < 10; i++) await store.setDoc('/plans/p' + i, { name: 'Plan ' + i, duration: '1h', price: 1000 * (i + 1), speed_limit: '2M/3M', is_active: 1 });
  await store.setDoc('/kiosks/k1', { name: 'Caseta', location: 'Entrada', is_active: 1, sort_order: 1 });

  // Lo que pide la página real en cada visita.
  const rutas = [...lee('index.html').matchAll(/loadPortalData\('(\/api\/[\w/-]+)'/g)].map((m) => m[1]).filter((v, i, a) => a.indexOf(v) === i);
  assert.deepEqual(rutas.sort(), ['/api/kiosks', '/api/plans', '/api/settings/public']);
  const intentos = '/api/vouchers/trial/status?mac=', par = (n) => n.toString(16).padStart(2, '0').toUpperCase(); assert.ok(lee('index.html').includes(intentos));
  const antes = usadas(), base = `http://127.0.0.1:${srv.address().port}`;
  for (let v = 0; v < 300; v++) assert.equal((await fetch(`${base}${intentos}02:00:00:00:${par(v >> 8)}:${par(v & 255)}`)).status, 200);
  for (let v = 0; v < 300; v++) for (const r of rutas) { const x = await fetch(base + r); assert.equal(x.status, 200); const d = await x.json(); if (r === '/api/plans') assert.equal(d.length, 10); if (r === '/api/kiosks') assert.equal(d.length, 1); }
  const gasto = usadas() - antes; srv.close();
  assert.ok(gasto >= 300 && gasto <= 315, `300 visitas gastaron ${gasto} lecturas`); console.log(`OK 1. 300 visitas al portal: ${gasto} lecturas (antes, 3.900)`);
}

function panel() {
  // Firestore simulado que cuenta los documentos que entrega, como los cobra Google: la lista completa al empezar y después cada cambio.
  let lecturas = 0, tareas = []; const datos = { vouchers: new Map(), sales: new Map() }, escuchas = [];
  const pasa = (f, v) => f.every(([campo, op, x]) => op === 'in' ? x.includes(v[campo]) : v[campo] === x);
  const foto = (l) => { const docs = [...l.visto].map((id) => ({ id, data: () => datos[l.col].get(id), ref: id })); return { empty: !docs.length, size: docs.length, forEach: (f) => docs.forEach(f), metadata: { fromCache: false } }; };
  const elige = (col, f) => [...datos[col]].filter(([, v]) => pasa(f, v)).map(([id]) => id);
  const consulta = (col, f = []) => ({
    where: (...x) => consulta(col, [...f, x]),
    get: async () => { const l = { col, visto: new Set(elige(col, f)) }; lecturas += Math.max(1, l.visto.size); return foto(l); },
    onSnapshot(...a) { const l = { col, f, visto: new Set(elige(col, f)), avisa: a.find((x) => typeof x === 'function') }; lecturas += Math.max(1, l.visto.size); escuchas.push(l); l.avisa(foto(l)); },
  });
  const escribe = (col, id, v) => { datos[col].set(id, { ...datos[col].get(id), ...v }); for (const l of escuchas) if (l.col === col) { const antes = l.visto.has(id), ahora = pasa(l.f, datos[col].get(id)); if (!antes && !ahora) continue; lecturas += 1; if (ahora) l.visto.add(id); else l.visto.delete(id); l.avisa(foto(l)); } };
  const hoy = new Date().toISOString();
  for (let i = 0; i < 400; i++) datos.vouchers.set('D' + i, { code: 'D' + i, plan_id: 'p1', plan_name: '1 Hora', status: 'available' });
  for (let i = 0; i < 600; i++) datos.vouchers.set('U' + i, { code: 'U' + i, plan_id: 'p1', plan_name: '1 Hora', status: 'expired', activated_at: '2026-12-01T15:00:00.000Z' });
  for (let i = 0; i < 500; i++) datos.sales.set('S' + i, { amount: 2000, plan_name: '1 Hora', created_at: '2026-12-01T15:00:00.000Z', date: '2026-12-01' });

  const celdas = {}, inventario = [], document = { getElementById: (id) => (celdas[id] = celdas[id] || { hidden: true, value: '', set innerHTML(_) {}, insertRow: () => ({ insertCell: () => ({}) }) }), querySelectorAll: () => [] };
  const window = { voucherInventory: { setStock: (n, p) => inventario.push([n, p && p.length]), setSales() {} }, document };
  vm.runInNewContext(lee('js/firebase-db.js'), { window, firebase: { apps: [{}], firestore: () => ({ collection: consulta, batch: () => ({ update() {}, commit: async () => {} }) }) }, console, Intl, Map, Date });
  const fuente = lee('js/admin.js'), pieza = (n) => { const m = new RegExp(`\\nfunction ${n}\\([\\s\\S]*?\\n}\\n`).exec(fuente); assert.ok(m, 'falta ' + n); return m[0]; };
  const variables = /\nvar _liveUsedVouchers[\s\S]*?\n\n/.exec(fuente)[0], abrir = new Function('window', 'document', 'setInterval', `${variables}
    function renderLiveVouchersMonitor() {} function updateLiveCountdowns() {} function renderTopPlansTable() {} function loadVouchers() {} function fmtMoney(n) { return n; }
    ${['setText', 'updateInventoryStock', 'startAdminRealtimeListeners', 'loadDashboard'].map(pieza).join('')} return loadDashboard;`)(window, document, (f, ms) => { tareas.push([f, ms]); return 1; });

  abrir(); const alAbrir = lecturas;
  assert.ok(alAbrir <= 1510, `abrir el panel gastó ${alAbrir} lecturas con 1.000 fichas y 500 ventas`);
  assert.equal(celdas['st-available'].textContent, 400); assert.equal(celdas['st-expired'].textContent, 600); assert.deepEqual(inventario.at(-1), [400, 1]);

  // Un día lleno con el panel abierto: 100 fichas que se activan, se confirman en el router y vencen, y 100 ventas.
  for (let i = 0; i < 100; i++) { escribe('vouchers', 'D' + i, { status: 'active', activated_at: hoy }); escribe('sales', 'N' + i, { amount: 2000, plan_name: '1 Hora', created_at: hoy, date: hoy.slice(0, 10) }); escribe('vouchers', 'D' + i, { mikrotik_synced: true }); if (i % 10 === 0) abrir(); }
  for (let i = 0; i < 100; i++) escribe('vouchers', 'D' + i, { status: 'expired' });
  tareas.filter(([, ms]) => ms >= 60000).forEach(([f]) => f());
  const gasto = lecturas - alAbrir;
  assert.ok(gasto <= 600, `100 ventas con el panel abierto gastaron ${gasto} lecturas`);
  assert.equal(celdas['st-available'].textContent, 300); assert.equal(celdas['st-expired'].textContent, 700); assert.equal(celdas['st-active'].textContent, 0); assert.deepEqual(inventario.at(-1), [300, 1]);
  console.log(`OK 2. Panel: ${alAbrir} lecturas al abrir y ${gasto} en un día de 100 ventas`);
}

(async () => { await portal(); panel(); console.log('OK test-lecturas-gratis'); process.exit(0); })().catch((e) => { console.error('FALLO', e && e.stack || e); process.exit(1); });
