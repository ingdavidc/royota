'use strict';
/**
 * Revocar desde el panel: la ficha queda anulada Y el router recibe la orden de borrarla.
 * Ejecuta el apiFetch real del panel (docs/js/admin.js) contra las rutas reales del servidor y Firestore simulado.
 *   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-panel-revocar.cjs"
 */
const assert = require('node:assert/strict');
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido');
for (const k of ['FIREBASE_SERVICE_ACCOUNT', 'GEMINI_API_KEY', 'WHATSAPP_TOKEN', 'MIKROTIK_PASS']) process.env[k] = ' ';
const TOK = 'token-router-sync-32-chars-minimum-A', SECRETO = 'panel-jwt-secret-min-32-characters-long!';
Object.assign(process.env, {
  NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'demo-royota-lab', DB_PATH: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'royota-revocar-')), 'f.db'),
  ADMIN_PASS: 'LabAdminPass!2026', JWT_SECRET: SECRETO, MIKROTIK_SYNC_TOKEN: TOK, MIKROTIK_CLOUD_SYNC_ONLY: 'true',
});

(async () => {
  const express = require('express'), jwt = require('jsonwebtoken'), store = require('../src/services/firestore-store');
  const app = express(); app.use(express.json());
  for (const r of ['mikrotik', 'vouchers']) app.use('/api/' + r, require('../src/routes/' + r));
  const srv = http.createServer(app); await new Promise((r) => srv.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${srv.address().port}`;

  // El apiFetch del panel, tal como se publica. Solo se simula el navegador (window y XMLHttpRequest).
  const fuente = fs.readFileSync(path.join(__dirname, '..', 'docs', 'js', 'admin.js'), 'utf8').replace(/\r\n/g, '\n');
  const funcion = (nombre) => { const m = new RegExp(`\\nfunction ${nombre}\\([\\s\\S]*?\\n}\\n`).exec(fuente); assert.ok(m, 'falta ' + nombre + ' en admin.js'); return m[0]; };
  class XMLHttpRequest {
    open(method, url) { this.o = { method, headers: {} }; this.url = url; }
    setRequestHeader(k, v) { this.o.headers[k] = v; }
    send(body) { fetch(this.url, { ...this.o, body: this.o.method === 'GET' ? undefined : body }).then(async (r) => { this.responseText = await r.text(); this.status = r.status; this.readyState = 4; this.onreadystatechange(); }, () => { this.status = 0; this.readyState = 4; this.onreadystatechange(); }); }
  }
  const ventana = { API_BASE: base, firebaseDb: {
    getFreshToken: async () => jwt.sign({ id: 1, username: 'admin', role: 'superadmin' }, SECRETO),
    revokeVoucher: (code) => store.setDoc('/vouchers/' + code, { status: 'revoked', revoked_at: new Date().toISOString() }), // igual que docs/js/firebase-db.js
  } };
  const apiFetch = new Function('window', 'XMLHttpRequest', 'localStorage', 'logout', `var TOKEN = null;${['getAuthTokenPromise', 'httpApiFetch', 'apiFetch'].map(funcion).join('')}return apiFetch;`)(ventana, XMLHttpRequest, { setItem() {} }, () => { throw new Error('el panel cerró la sesión'); });

  let seg = 7 * 3600;
  const sync = async () => { seg += 5; const u = [seg / 3600, (seg % 3600) / 60, seg % 60].map((x) => String(Math.floor(x)).padStart(2, '0')).join(':'); return (await fetch(`${base}/api/mikrotik/sync/vouchers.rsc?u=${u}`, { headers: { 'X-Sync-Token': TOK } })).text(); };
  const borra = async (code) => { for (let i = 0; i < 4; i++) { const t = await sync(); if (new RegExp(`hotspot user remove \\[find[^\\]]*"${code}"`).test(t) && new RegExp(`hotspot active remove \\[find[^\\]]*"${code}"`).test(t)) return true; await new Promise((r) => setTimeout(r, 200)); } return false; };

  await store.setDoc('/plans/p1', { id: 'p1', name: '1 Hora Premium', duration: '1h', price: 3000, speed_limit: '5M/10M', is_active: 1, profile_name: '1 Hora Premium' });
  const ficha = (code) => store.setDoc('/vouchers/' + code, { code, plan_id: 'p1', plan_name: '1 Hora Premium', duration: '1h', price: 3000, speed_limit: '5M/10M', status: 'available', mikrotik_synced: true, batch_id: 'b', created_at: new Date().toISOString() });

  // 1) Ficha en uso: el cliente la activó en el portal y el dueño la revoca.
  await ficha('LABAA1');
  const a = await fetch(`${base}/api/vouchers/activate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'LABAA1', mac: 'AA:BB:CC:00:00:01', ip: '192.168.20.50' }) });
  assert.equal(a.status, 200, await a.text()); await sync();
  await apiFetch('POST', '/api/vouchers/revoke/LABAA1');
  const v = await store.getDoc('/vouchers/LABAA1');
  assert.equal(v.status, 'revoked'); assert.ok(v.revoked_at);
  assert.ok(await borra('LABAA1'), 'el router debe recibir la orden de cerrar la sesión y borrar la ficha');
  console.log('OK 1. Ficha en uso: queda revocada y el router recibe la orden de sacarla y borrarla');

  // 2) Ficha sin usar.
  await ficha('LABAA2'); await apiFetch('POST', '/api/vouchers/revoke/LABAA2');
  assert.equal((await store.getDoc('/vouchers/LABAA2')).status, 'revoked'); assert.ok(await borra('LABAA2'), 'también se borra una ficha sin usar');
  const b = await fetch(`${base}/api/vouchers/activate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'LABAA2', mac: 'AA:BB:CC:00:00:02', ip: '192.168.20.51' }) });
  assert.equal(b.status, 400); console.log('OK 2. Ficha sin usar: se borra del router y el portal ya no la acepta');

  // 3) Si el servidor no responde, el panel lo dice y la ficha no queda a medias.
  await ficha('LABAA3'); ventana.API_BASE = 'http://127.0.0.1:9';
  await assert.rejects(apiFetch('POST', '/api/vouchers/revoke/LABAA3'), (e) => Boolean(e.error));
  assert.equal((await store.getDoc('/vouchers/LABAA3')).status, 'available'); console.log('OK 3. Sin servidor, el panel avisa y la ficha no queda a medias');
  console.log('OK test-panel-revocar'); srv.close(); process.exit(0);
})().catch((e) => { console.error('FALLO', e && e.message || e); process.exit(1); });
