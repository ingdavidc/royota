'use strict';
/**
 * Las lecturas de Firestore caben en la cuota gratuita (50.000 por día), aun en un día lleno. El 25-dic-2026 se agotó a las 5:30 p. m.
 *   1) Portal: las visitas usan el servidor, que guarda ajustes, planes y casetas en memoria. Cada visita solo gasta una lectura propia:
 *      los intentos de pago de ese celular.
 *   2) Panel: la primera vez lee cada ficha y cada venta; después el navegador recuerda los días cerrados y abrirlo solo lee las
 *      disponibles y lo de hoy. Con el panel abierto, cada cambio cuesta una lectura por documento.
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
  const app = express(); process.env.ENABLE_WEATHER = 'false'; for (const r of ['settings', 'plans', 'kiosks', 'vouchers', 'weather']) app.use('/api/' + r, require('../src/routes/' + r));
  const srv = http.createServer(app); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  await store.setDoc('/settings/general', { business_name: 'Río Royota', whatsapp_number: '573000000000', online_purchase_active: '1' });
  for (let i = 0; i < 10; i++) await store.setDoc('/plans/p' + i, { name: 'Plan ' + i, duration: '1h', price: 1000 * (i + 1), speed_limit: '2M/3M', is_active: 1 });
  await store.setDoc('/kiosks/k1', { name: 'Caseta', location: 'Entrada', is_active: 1, sort_order: 1 });

  // Lo que pide la página real en cada visita.
  const rutas = [...lee('index.html').matchAll(/loadPortalData\('(\/api\/[\w/-]+)'/g)].map((m) => m[1]).filter((v, i, a) => a.indexOf(v) === i);
  assert.deepEqual(rutas.sort(), ['/api/kiosks', '/api/plans', '/api/settings/public', '/api/weather']);
  const intentos = '/api/vouchers/trial/status?mac=', par = (n) => n.toString(16).padStart(2, '0').toUpperCase(); assert.ok(lee('index.html').includes(intentos));
  const antes = usadas(), base = `http://127.0.0.1:${srv.address().port}`;
  for (let v = 0; v < 300; v++) assert.equal((await fetch(`${base}${intentos}02:00:00:00:${par(v >> 8)}:${par(v & 255)}`)).status, 200);
  for (let v = 0; v < 300; v++) for (const r of rutas) { const x = await fetch(base + r); assert.equal(x.status, 200); const d = await x.json(); if (r === '/api/plans') assert.equal(d.length, 10); if (r === '/api/kiosks') assert.equal(d.length, 1); }
  const gasto = usadas() - antes; srv.close();
  assert.ok(gasto >= 300 && gasto <= 315, `300 visitas gastaron ${gasto} lecturas`); console.log(`OK 1. 300 visitas al portal: ${gasto} lecturas (antes, 3.900)`);
}

async function panel() {
  // Firestore simulado que cuenta los documentos que entrega, como los cobra Google: la lista completa al empezar y después cada cambio.
  let lecturas = 0, ahora = Date.parse('2026-12-24T15:00:00.000Z'); const datos = { vouchers: new Map(), sales: new Map() }, escuchas = [];
  class Reloj extends Date { constructor(...x) { if (x.length) super(...x); else super(ahora); } static now() { return ahora; } }
  const pasa = (f, v) => f.every(([campo, op, x]) => op === 'in' ? x.includes(v[campo]) : op === '>=' ? typeof v[campo] === 'string' && v[campo] >= x : v[campo] === x);
  const foto = (l) => { const docs = [...l.visto].map((id) => ({ id, data: () => ({ ...datos[l.col].get(id) }), ref: id })); return { empty: !docs.length, size: docs.length, forEach: (f) => docs.forEach(f), metadata: { fromCache: false } }; };
  const elige = (col, f) => [...datos[col]].filter(([, v]) => pasa(f, v)).map(([id]) => id);
  const escribe = (col, id, v) => { datos[col].set(id, { ...datos[col].get(id), ...v }); for (const l of escuchas) if (l.col === col) { const antes = l.visto.has(id), cumple = pasa(l.f, datos[col].get(id)); if (!antes && !cumple) continue; lecturas += 1; if (cumple) l.visto.add(id); else l.visto.delete(id); l.avisa(foto(l)); } };
  const iso = () => new Date(ahora).toISOString(), dia = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date(ms));
  const usa = (id) => escribe('vouchers', id, { status: 'active', activated_at: iso(), expires_at: new Date(ahora + 3600_000).toISOString() });
  const vende = (id, f = iso()) => escribe('sales', id, { amount: 2000, plan_name: '1 Hora', created_at: f, date: dia(Date.parse(f)) });
  for (let i = 0; i < 400; i++) datos.vouchers.set('D' + i, { code: 'D' + i, plan_id: 'p1', plan_name: '1 Hora', status: 'available' });
  const antigua = (i) => `2026-12-${String(1 + (i % 20)).padStart(2, '0')}T15:00:00.000Z`;
  for (let i = 0; i < 600; i++) datos.vouchers.set('U' + i, { code: 'U' + i, plan_id: 'p1', plan_name: '1 Hora', status: 'expired', activated_at: antigua(i) });
  for (let i = 0; i < 500; i++) datos.sales.set('S' + i, { amount: 2000, plan_name: '1 Hora', created_at: antigua(i), date: antigua(i).slice(0, 10) });
  datos.sales.get('S1').created_at = { toDate: () => new Date('2026-12-02T15:00:00.000Z') }; datos.vouchers.get('U1').activated_at = '2026-12-02 15:00:00'; // formatos antiguos

  // Un navegador conserva su memoria entre una apertura y otra; cada apertura es una página nueva.
  const navegador = (conMemoria = true) => {
    const memoria = new Map(); let cierra = () => {};
    return { memoria, async abre() {
      cierra(); const antes = lecturas, mias = [], tareas = [], celdas = {}, inventario = []; let ventas = null, abiertas = 0;
      const consulta = (col, f = []) => ({
        where: (...x) => consulta(col, [...f, x]),
        get: async () => { const l = { col, visto: new Set(elige(col, f)) }; lecturas += Math.max(1, l.visto.size); return foto(l); },
        onSnapshot(...x) { const l = { col, f, visto: new Set(elige(col, f)), avisa: x.find((y) => typeof y === 'function') }; lecturas += Math.max(1, l.visto.size); escuchas.push(l); mias.push(l); l.avisa(foto(l)); return () => {}; },
      });
      cierra = () => mias.forEach((l) => escuchas.splice(escuchas.indexOf(l), 1));
      const document = { getElementById: (id) => (celdas[id] = celdas[id] || { hidden: true, value: '', set innerHTML(_) {}, insertRow: () => ({ insertCell: () => ({}) }) }), querySelectorAll: () => [] };
      const window = { voucherInventory: { setStock: (n, p) => inventario.push([n, p && p.length]), setSales() {} }, salesHistory: { setSales: (l) => { ventas = l; } }, document };
      if (conMemoria) window.indexedDB = { open() { // lo indispensable de IndexedDB
        abiertas++;
        const pedido = {}, base = { createObjectStore() {}, close() { abiertas--; }, transaction() { const tx = { objectStore: () => ({ get: (k) => ({ result: memoria.has(k) ? structuredClone(memoria.get(k)) : undefined }), put: (v, k) => { memoria.set(k, structuredClone(v)); return {}; }, clear: () => { memoria.clear(); return {}; } }) }; setTimeout(() => tx.oncomplete(), 0); return tx; } };
        setTimeout(() => { pedido.result = base; pedido.onupgradeneeded(); pedido.onsuccess(); }, 0); return pedido;
      } };
      vm.runInNewContext(lee('js/firebase-db.js'), { window, firebase: { apps: [{}], firestore: () => ({ collection: consulta, batch: () => ({ update() {}, commit: async () => {} }) }) }, console, Intl, Map, Date: Reloj, setTimeout, localStorage: { removeItem() {} } });
      const listas = [], original = window.firebaseDb.onUsedVouchersChange; window.firebaseDb.onUsedVouchersChange = (cb) => original((x) => { listas.push(x.list.length); cb(x); });
      const fuente = lee('js/admin.js'), pieza = (n) => { const m = new RegExp(`\\nfunction ${n}\\([\\s\\S]*?\\n}\\n`).exec(fuente); assert.ok(m, 'falta ' + n); return m[0]; };
      const variables = /\nvar _liveUsedVouchers[\s\S]*?\n\n/.exec(fuente)[0], tablero = new Function('window', 'document', 'setInterval', `${variables}
        function renderLiveVouchersMonitor() {} function updateLiveCountdowns() {} function renderTopPlansTable() {} function loadVouchers() {} var _batches = null; function fmtMoney(n) { return n; }
        ${['setText', 'updateInventoryStock', 'renderBatches', 'startAdminRealtimeListeners', 'loadDashboard'].map(pieza).join('')} return loadDashboard;`)(window, document, (f, ms) => { tareas.push([f, ms]); return 1; });
      tablero(); do await new Promise((r) => setTimeout(r, 5)); while (!listas.length || !ventas || abiertas);
      const n = (id) => celdas[id].textContent, cuenta = (s) => [...datos.vouchers.values()].filter((v) => (v.status === 'active' && (Date.parse(v.expires_at) <= ahora || dia(Date.parse(v.activated_at)) < dia(ahora)) ? 'expired' : v.status) === s).length;
      const revisa = (nota) => {
        const total = [...datos.sales.values()], suma = (f) => total.filter(f).reduce((x, s) => x + s.amount, 0), hoy = dia(ahora);
        assert.deepEqual([n('st-available'), n('st-active'), n('st-sold'), n('st-expired')], ['available', 'active', 'sold', 'expired'].map(cuenta), nota);
        assert.deepEqual([n('st-today'), n('st-month'), ventas.length], [suma((s) => s.date === hoy), suma((s) => s.date.slice(0, 7) === hoy.slice(0, 7)), total.length], nota);
        assert.deepEqual(inventario.at(-1), [cuenta('available'), 1], nota); assert.equal(listas.at(-1), cuenta('active') + cuenta('sold') + cuenta('expired'), nota);
      };
      revisa('al abrir'); assert.equal(listas.length, 1, 'no muestra una lista a medias'); return { gasto: lecturas - antes, revisa, tablero, tareas, db: window.firebaseDb };
    } };
  };

  const casa = navegador(); let p = await casa.abre(); const primera = p.gasto;
  assert.ok(primera <= 1510, `la primera vez gastó ${primera} lecturas con 1.000 fichas y 500 ventas`); assert.equal(casa.memoria.size, 2);

  // Un día lleno con el panel abierto: 100 fichas que se activan, se confirman en el router y vencen, y 100 ventas.
  let antes = lecturas;
  for (let i = 0; i < 100; i++) { ahora += 60_000; usa('D' + i); vende('N' + i); escribe('vouchers', 'D' + i, { mikrotik_synced: true }); if (i % 10 === 0) p.tablero(); }
  p.revisa('tras 100 ventas'); for (let i = 0; i < 100; i++) escribe('vouchers', 'D' + i, { status: 'expired' });
  p.tareas.filter(([, ms]) => ms >= 60000).forEach(([f]) => f()); const jornada = lecturas - antes; p.revisa('al vencer');
  assert.ok(jornada <= 600, `100 ventas con el panel abierto gastaron ${jornada} lecturas`);

  // Abrirlo otra vez el mismo día: las 300 disponibles y lo de hoy. Una pagada en línea sin usar, otra que se usa y otra revocada.
  escribe('vouchers', 'D100', { status: 'sold', sold_at: iso() }); escribe('vouchers', 'D101', { status: 'sold', sold_at: iso() }); vende('W100'); vende('W101'); usa('D102'); vende('N102');
  p = await casa.abre(); const otraVez = p.gasto; assert.ok(otraVez <= 520, `abrir de nuevo gastó ${otraVez} lecturas`);
  usa('D101'); escribe('vouchers', 'D102', { status: 'revoked' }); p.revisa('usada y revocada'); p = await casa.abre();

  // De madrugada se registran ventas de la noche hechas sin base de datos: el día anterior sigue abierto hasta las 6 a. m.
  ahora = Date.parse('2026-12-25T05:30:00.000Z'); usa('D110'); vende('N110');
  ahora = Date.parse('2026-12-25T07:00:00.000Z'); p = await casa.abre(); ahora += 3600_000; vende('T1', '2026-12-25T02:00:00.000Z'); escribe('vouchers', 'D103', { status: 'active', activated_at: '2026-12-25T02:00:00.000Z', expires_at: '2026-12-25T03:00:00.000Z' });
  ahora = Date.parse('2026-12-25T13:00:00.000Z'); p = await casa.abre(); usa('D104'); vende('N104'); p.revisa('mañana siguiente'); p = await casa.abre(); escribe('vouchers', 'D100', { status: 'revoked' }); const manana = (await casa.abre()).gasto; assert.ok(manana <= 310, `a la mañana siguiente gastó ${manana}`);
  // Un equipo con el reloj tres días adelantado no deja de ver las ventas nuevas.
  const real = ahora; ahora += 3 * 86400_000; p = await casa.abre(); ahora = real; usa('D105'); vende('N105'); p = await casa.abre(); p.revisa('reloj adelantado');
  // Pasada una semana se lee todo otra vez; sin memoria del navegador, siempre. Cerrar la sesión la borra.
  ahora += 8 * 86400_000; p = await casa.abre(); assert.ok(p.gasto > 1400); const sin = navegador(false); await sin.abre(); assert.ok((await sin.abre()).gasto > 1400);
  await p.db.logout(); assert.equal(casa.memoria.size, 0);
  console.log(`OK 2. Panel: ${primera} lecturas la primera vez, ${jornada} en un día de 100 ventas, ${otraVez} al abrirlo de nuevo ese día y ${manana} a la mañana siguiente (antes, más de 1.500 cada vez)`);
}

(async () => { await portal(); await panel(); console.log('OK test-lecturas-gratis'); process.exit(0); })().catch((e) => { console.error('FALLO', e && e.stack || e); process.exit(1); });
