'use strict';
/**
 * Compra desde el WiFi de punta a punta en un navegador real: el portal de docs/, las rutas reales del servidor y Firestore simulado.
 * El MikroTik (lee el SYNC, confirma y recibe a los clientes) y Wompi son simulados. No sale nada a internet.
 * Falla si el navegador muestra su advertencia de formulario no protegido: a un cliente que va a pagar lo hace devolverse.
 * Tras la entrada responde como el router del sitio: con su página y la dirección escrita con «&amp;». PAGINA_ROUTER=<archivo> prueba otra página.
 * Al final, otro teléfono paga y pierde la ventana antes de ver su ficha (puede pasar en el iPhone al abrir Nequi): al volver al portal la recupera.
 * También: el WiFi deja de estar listo por un momento (corte breve) antes de crear la orden y al tocar «Pagar en línea»; el portal espera y sigue solo.
 * Y a un tercero le rechazan el pago: el portal le deja usar su segundo intento, no lo manda a la caseta.
 *   CHROME="C:/…/chrome.exe" firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-portal-pago-wifi.cjs"
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto'), fs = require('node:fs'), http = require('node:http'), https = require('node:https'), os = require('node:os'), path = require('node:path');
const { spawn } = require('node:child_process'), { EventEmitter } = require('node:events');
assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido');
const CHROME = [process.env.CHROME, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome'].find((x) => x && fs.existsSync(x));
assert.ok(CHROME, 'indica el navegador con CHROME=<ruta>');
for (const k of ['FIREBASE_SERVICE_ACCOUNT', 'GEMINI_API_KEY', 'WHATSAPP_TOKEN', 'MIKROTIK_PASS']) process.env[k] = ' ';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'royota-pw-')), TOK = 'token-router-sync-32-chars-minimum-A';
Object.assign(process.env, {
  NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'demo-royota-lab', DB_PATH: path.join(tmp, 'f.db'), ADMIN_PASS: 'LabAdminPass!2026',
  JWT_SECRET: 'pw-jwt-secret-min-32-characters-long!!', MIKROTIK_SYNC_TOKEN: TOK, MIKROTIK_CLOUD_SYNC_ONLY: 'true', ENABLE_PAYMENT_ACCESS_PROBE: 'true',
  ENABLE_LIVE_WOMPI_PAYMENTS: 'true', ENABLE_ROUTER_INFRA_CHANGES: 'false',
  WOMPI_PROD_PUBLIC_KEY: 'pub_prod_lab', WOMPI_PROD_EVENTS_SECRET: 'lab-events-secret', WOMPI_PROD_PRIVATE_KEY: 'lab-private-key', WOMPI_SANDBOX_EVENTS_SECRET: ' ',
});
https.request = function (url, options, cb) { // Wompi simulado: crea el enlace y no conoce ninguna transacción
  const u = typeof url === 'string' || url instanceof URL ? new URL(url) : null, opts = u ? options || {} : url;
  assert.equal(u ? u.hostname : opts.hostname || opts.host, 'production.wompi.co', 'solo Wompi simulado');
  const req = new EventEmitter(); req.write = () => {}; req.setTimeout = () => req; req.destroy = () => {};
  req.end = () => {
    const res = new EventEmitter(); res.statusCode = 201; res.headers = {}; res.setEncoding = () => {};
    const f = cb || (typeof options === 'function' ? options : null); if (f) f(res); req.emit('response', res);
    process.nextTick(() => { res.emit('data', JSON.stringify({ data: (opts.method || 'GET') === 'POST' ? { id: 'lnk_lab' } : [] })); res.emit('end'); });
  };
  return req;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAC = 'AA:BB:CC:11:22:33', MAC2 = 'AA:BB:CC:11:22:44', PORTAL = 'https://royota.dctelematica.com/', ROUTER = 'http://192.168.20.1/login', DOCS = path.join(__dirname, '..', 'docs');
const ok = (m) => console.log('OK', m);
// RouterOS 7.25.1 no salta al destino: muestra alogin.html y escribe la dirección con «&amp;», y la versión -esc con %XX (no sirve como enlace).
const PAGINA = fs.readFileSync(process.env.PAGINA_ROUTER || path.join(__dirname, 'fixtures', 'alogin-router-sitio.html'), 'utf8');
const paginaRouter = (dst) => PAGINA.split('$(link-orig-esc)').join(encodeURIComponent(dst).replace(/_/g, '%5F')).split('$(link-orig)').join(dst.replace(/&/g, '&amp;'));

(async () => {
  const express = require('express'), store = require('../src/services/firestore-store');
  const app = express(); app.use(express.json());
  for (const r of ['mikrotik', 'vouchers', 'payments']) app.use('/api/' + r, require('../src/routes/' + r));
  app.use((_q, s) => s.status(404).json({ error: 'fuera de la prueba' }));
  const srv = http.createServer(app); await new Promise((r) => srv.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${srv.address().port}`;
  const PLAN = { id: 'p5', name: '5 Horas Basico', duration: '5h', price: 5000, speed_limit: '2M/3M', is_active: 1, profile_name: 'perfil-5h' };
  await store.setDoc('/plans/p5', PLAN); await store.setDoc('/settings/general', { online_purchase_active: '1' });
  for (const code of ['WSP-LABC5', 'WSP-LABC6']) await store.setDoc('/vouchers/' + code, { code, plan_id: 'p5', status: 'available', pool_type: 'bot_pool', mikrotik_synced: true });

  // ── MikroTik simulado ──
  const rt = { users: new Map([['WSP-LABC5', { profile: 'perfil-5h' }], ['WSP-LABC6', { profile: 'perfil-5h' }]]), mac: MAC, active: null, entradas: [], fin: false }, H = { headers: { 'X-Sync-Token': TOK } };
  const ack = (q) => fetch(`${base}/api/mikrotik/sync/ack?${q}`, H); let seg = 6 * 3600;
  const router = (async () => {
    while (!rt.fin) {
      seg += 1; const u = [seg / 3600, (seg % 3600) / 60, seg % 60].map((x) => String(Math.floor(x)).padStart(2, '0')).join(':');
      const rsc = await (await fetch(`${base}/api/mikrotik/sync/vouchers.rsc?u=${u}`, H)).text();
      if (/paso de limpieza/.test(rsc)) await fetch(`${base}/api/mikrotik/sync/disk-step?n=78&r=0&f=204800&h=0&p=10`, H);
      if (!rt.sinFiltro && /payment_access=" \. \$checkoutState/.test(rsc)) await ack('payment_access=ready&pf=ligero');
      for (const [, code, mac] of rsc.matchAll(/hotspot user add name="(P[A-Z0-9]{10})" password="\1" mac-address="([0-9A-F:]{17})" profile="royota-checkout"/g)) { rt.users.set(code, { mac, profile: 'royota-checkout' }); await ack(`q=CHECKOUT_${code}&pc=${code}`); }
      const listo = [];
      for (const [, op] of rsc.matchAll(/(?:royAckQ|payHandoffAcks) \. "([A-Za-z0-9_-]+),"/g)) {
        const pase = /^END_PAY_(P[A-Z0-9]{10})$/.exec(op); if (pase) { if (rt.active && rt.active.user === pase[1]) rt.active = null; rt.users.delete(pase[1]); } listo.push(op);
      }
      if (listo.length) await ack('q=' + listo.join(','));
      if (rt.active && rt.active.user[0] === 'P') await ack(`ap=${rt.active.user}~${Math.round((Date.now() - rt.active.t) / 1000)}`);
      await sleep(1000);
    }
  })().catch((e) => { rt.error = e; });
  const entrar = (datos) => { // respuesta del hotspot a la entrada (formulario o dirección)
    const f = new URLSearchParams(datos), user = f.get('username'), x = rt.users.get(user); const r = { user, ok: false };
    if (rt.active) r.motivo = 'ya había una sesión'; else if (!x || (x.mac && x.mac !== rt.mac)) r.motivo = 'usuario desconocido'; else { r.ok = true; rt.active = { user, t: Date.now() }; }
    rt.entradas.push(r); return r.ok ? { pagina: paginaRouter(f.get('dst') || '') } : { salto: `${PORTAL}?mac=${encodeURIComponent(rt.mac)}&error=${encodeURIComponent(r.motivo)}` };
  };

  // ── Navegador ──
  const puerto = 9400 + Math.floor(Math.random() * 400);
  const nav = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${puerto}`, `--user-data-dir=${path.join(tmp, 'perfil')}`, '--no-first-run', '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--disable-web-security', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank'], { stdio: 'ignore' });
  let tabs = []; for (let i = 0; i < 80 && !tabs.length; i++) { try { tabs = (await (await fetch(`http://127.0.0.1:${puerto}/json/list`)).json()).filter((x) => x.type === 'page'); } catch (_) {} if (!tabs.length) await sleep(250); }
  const ws = new WebSocket(tabs[0].webSocketDebuggerUrl); await new Promise((r) => { ws.onopen = r; });
  let n = 0; const espera = new Map(), abiertas = [];
  const cdp = (method, params = {}) => new Promise((r) => { const id = ++n; espera.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  const b64 = (x) => Buffer.from(x).toString('base64'), TIPO = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };
  async function atiende({ requestId, request }) {
    const u = new URL(request.url), da = (responseCode, body, type = 'text/html; charset=utf-8', extra = []) => cdp('Fetch.fulfillRequest', { requestId, responseCode, responseHeaders: [{ name: 'Content-Type', value: type }, { name: 'Access-Control-Allow-Origin', value: '*' }, ...extra], body: b64(body) });
    if (u.hostname === 'royota.dctelematica.com') { const f = path.join(DOCS, u.pathname === '/' ? 'index.html' : decodeURIComponent(u.pathname)); return fs.existsSync(f) && fs.statSync(f).isFile() ? da(200, fs.readFileSync(f), TIPO[path.extname(f)] || 'application/octet-stream') : da(404, ''); }
    if (u.hostname === 'royota-bot.onrender.com') { const r = await fetch(base + u.pathname + u.search, { method: request.method, headers: { 'Content-Type': 'application/json' }, body: request.postData }); return da(r.status, Buffer.from(await r.arrayBuffer()), 'application/json'); }
    if (u.origin + u.pathname === ROUTER) { const r = entrar(request.postData || u.search); return r.pagina ? da(200, r.pagina) : da(302, '', 'text/html', [{ name: 'Location', value: r.salto }]); }
    if (u.origin === new URL(ROUTER).origin) return da(404, '<title>Error 404: Not Found</title>');
    if (u.hostname === 'checkout.wompi.co') { if (u.pathname.startsWith('/l/')) abiertas.push(request.url); return da(200, '<title>Wompi simulado</title>Pago'); }
    return cdp('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
  }
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id) { espera.get(d.id)?.(d.result || d.error); espera.delete(d.id); } else if (d.method === 'Fetch.requestPaused') atiende(d.params).catch((e) => { rt.error = e; }); };
  await cdp('Page.enable'); await cdp('Runtime.enable'); await cdp('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `try{localStorage.setItem('royota_cached_plans',${JSON.stringify(JSON.stringify([PLAN]))});localStorage.setItem('royota_cached_settings','{"online_purchase_active":"1"}')}catch(_){}` });
  const ev = async (expression) => { const r = await cdp('Runtime.evaluate', { expression, returnByValue: true }); return r.result && r.result.value; };
  const revisaAviso = async () => { if (await ev("location.protocol==='chrome-error:'&&!!document.getElementById('proceed-button')")) throw new Error('el navegador detuvo la compra con una advertencia'); };
  const hasta = async (que, expr, ms = 25000) => { const t = Date.now(); for (;;) { if (rt.error) throw rt.error; await revisaAviso(); const v = typeof expr === 'function' ? expr() : await ev(expr); if (v) return v; if (Date.now() - t > ms) throw new Error(`${que}. Pantalla: ${await ev('location.href.slice(0,150)+" | "+(document.body?document.body.innerText:"").replace(/\\s+/g," ").slice(0,500)')} | aviso: ${await ev('(document.getElementById("checkoutAccessNotice")||{}).textContent')}`); await sleep(200); } };
  const visible = (id) => `(()=>{const e=document.getElementById('${id}');return !!e&&e.getClientRects().length>0})()`;

  try {
    await hasta('el router confirma el filtro', () => rt.listo || (fetch(`${base}/api/vouchers/trial/access`).then((r) => r.json()).then((j) => { rt.listo = j.ready; }), false));
    // 1) El cliente se conecta al WiFi sin ficha ni datos: abre el portal, elige el plan y toca «Pagar en línea».
    await cdp('Page.navigate', { url: `${PORTAL}?mac=${encodeURIComponent(MAC)}&ip=192.168.20.57&link-login=${encodeURIComponent(ROUTER)}` });
    await hasta('aparece el botón de compra en línea', visible('btnAbrirWompiDirecto')); await ev("document.getElementById('btnAbrirWompiDirecto').click()");
    await hasta('aparece el plan o la orden', `${visible('btnWompiCheckout')}||!!document.querySelector('#wompiModalPlansList .wompi-picker-item')`);
    if (!(await ev(visible('btnWompiCheckout')))) await ev("document.querySelector('#wompiModalPlansList .wompi-picker-item').click()");
    await hasta('la orden queda lista', visible('btnWompiCheckout'));
    // Antes del toque: el botón dice qué hacer y cuánto cuesta, va primero, y nada sugiere que el pago ya está en curso.
    assert.match(await ev("document.getElementById('btnWompiCheckout').textContent"), /^Toca aquí para pagar \$5[.,]000$/);
    assert.equal(await ev(visible('wompiWaitingStatus')), false, 'no dice que espera el pago antes de tocar el botón');
    assert.ok(await ev("document.getElementById('btnWompiCheckout').getBoundingClientRect().bottom<=document.getElementById('checkoutPayTips').getBoundingClientRect().top"), 'el botón va antes de las instrucciones');
    if (process.env.CAPTURA) { await cdp('Emulation.setDeviceMetricsOverride', { width: 360, height: 640, deviceScaleFactor: 2, mobile: true }); await sleep(400); fs.writeFileSync(process.env.CAPTURA, Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64')); }
    const t0 = Date.now(); await ev("document.getElementById('btnWompiCheckout').click()"); assert.ok(await ev(visible('wompiWaitingStatus')), 'tras el toque sí espera el pago');
    assert.ok(await ev(visible('checkoutStayNotice')), 'avisa que no cierre la ventana cuando el router diga «¡Conexión Exitosa!»');
    if (process.env.CAPTURA) fs.writeFileSync(process.env.CAPTURA.replace('.png', '-2.png'), Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    ok('1. El portal muestra el plan y crea la orden de pago');

    // 2) Entra con el acceso temporal y se abre la página de pago, sin más toques.
    await hasta('se abre la página de pago', () => abiertas.length > 0, 30000);
    assert.equal(abiertas[0], 'https://checkout.wompi.co/l/lnk_lab'); assert.equal(rt.entradas.length, 1); assert.ok(rt.entradas[0].ok); assert.match(rt.entradas[0].user, /^P[A-Z0-9]{10}$/);
    ok(`2. Entra solo con el acceso temporal y abre la página de pago en ${Math.round((Date.now() - t0) / 1000)} s`);

    // 3) Wompi confirma el pago y devuelve al cliente al portal: recibe la ficha y queda conectado con ella.
    const aprueba = async (reference, id, status = 'APPROVED') => {
      const ts = Math.floor(Date.now() / 1000), tx = { id, status, amount_in_cents: 500000, reference, payment_link_id: 'lnk_lab', currency: 'COP' };
      const checksum = crypto.createHash('sha256').update(`${tx.id}${tx.status}${tx.amount_in_cents}${ts}lab-events-secret`).digest('hex');
      const w = await fetch(`${base}/api/payments/wompi-webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'transaction.updated', data: { transaction: tx }, timestamp: ts, signature: { checksum, properties: ['transaction.id', 'transaction.status', 'transaction.amount_in_cents'] } }) });
      assert.equal(w.status, 200, await w.text());
    };
    const ref = (await store.getDoc('/wa_trials/' + encodeURIComponent(MAC))).payment_reference;
    await aprueba(ref, 'tx-lab-1');
    await cdp('Page.navigate', { url: `${PORTAL}?modo=wompi_retorno&ref=${encodeURIComponent(ref)}&id=tx-lab-1&env=prod` });
    await hasta('el portal entrega la ficha pagada', `/WSP-LABC5/.test((document.getElementById('wompiVoucherDisplay')||{}).textContent||'')`);
    await hasta('el teléfono queda conectado con la ficha', () => rt.active && rt.active.user === 'WSP-LABC5', 40000);
    await hasta('el portal muestra la bienvenida', visible('wifiWelcome'));
    assert.equal((await store.getDoc('/payment_orders/' + ref)).status, 'APPROVED');
    ok('3. Pago aprobado: el portal entrega la ficha, cierra el acceso temporal y conecta el teléfono con la ficha');

    // 4) Otro teléfono paga, pero su ventana del WiFi se cerró al pasar a la aplicación del banco: no guarda nada de la compra.
    const api = (ruta, body) => fetch(base + ruta, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}).then(async (r) => ({ estado: r.status, ...(await r.json()) }));
    const estado = (mac) => api('/api/vouchers/trial/status?mac=' + encodeURIComponent(mac));
    assert.equal((await estado(MAC)).paidReference, null, 'una ficha en uso no se vuelve a ofrecer');
    const ref2 = (await api('/api/payments/wompi/create-order', { plan_name: PLAN.name, client_mac: MAC2 })).order.reference;
    const pedido = await api('/api/vouchers/trial/request', { mac: MAC2, reference: ref2 }); assert.ok([200, 202].includes(pedido.estado), JSON.stringify(pedido));
    assert.equal((await estado(MAC2)).paidReference, null, 'un pago sin aprobar no se ofrece como ficha');
    await aprueba(ref2, 'tx-lab-2'); assert.equal((await estado(MAC2)).paidReference, ref2);
    assert.equal((await estado('AA:BB:CC:11:22:55')).paidReference ?? null, null, 'otro equipo no la recibe');
    rt.mac = MAC2; rt.active = null; await ev('localStorage.clear()');
    await cdp('Page.navigate', { url: `${PORTAL}?mac=${encodeURIComponent(MAC2)}&ip=192.168.20.58&link-login=${encodeURIComponent(ROUTER)}` });
    await hasta('el portal recupera la ficha pagada', `/WSP-LABC6/.test((document.getElementById('wompiVoucherDisplay')||{}).textContent||'')`);
    await hasta('el teléfono queda conectado con la ficha recuperada', () => rt.active && rt.active.user === 'WSP-LABC6', 40000);
    assert.equal((await estado(MAC2)).paidReference, null, 'ya usada, no se vuelve a ofrecer');
    ok('4. Si el teléfono pierde la ventana después de pagar, al volver al portal recupera su ficha y queda conectado');

    // 5) A otro teléfono le rechazan el pago (sin saldo, por ejemplo): puede usar su segundo intento.
    const MAC3 = 'AA:BB:CC:11:22:66', ref3 = (await api('/api/payments/wompi/create-order', { plan_name: PLAN.name, client_mac: MAC3 })).order.reference;
    await api('/api/vouchers/trial/request', { mac: MAC3, reference: ref3 }); await aprueba(ref3, 'tx-lab-3', 'DECLINED');
    rt.mac = MAC3; rt.active = null; await ev('localStorage.clear()'); const antes = abiertas.length;
    await cdp('Page.navigate', { url: `${PORTAL}?modo=wompi_retorno&ref=${encodeURIComponent(ref3)}&id=tx-lab-3&mac=${encodeURIComponent(MAC3)}` });
    await hasta('el portal explica que puede intentar otra vez', `/Puedes intentarlo otra vez/.test((document.getElementById('statusBox')||{}).textContent||'')&&${visible('btnAbrirWompiDirecto')}`);
    await sleep(3000); await ev("document.getElementById('btnAbrirWompiDirecto').click()");
    await hasta('aparece el plan', "!!document.querySelector('#wompiModalPlansList .wompi-picker-item')"); await ev("document.querySelector('#wompiModalPlansList .wompi-picker-item').click()");
    await hasta('la segunda orden queda lista', visible('btnWompiCheckout')); await ev("document.getElementById('btnWompiCheckout').click()");
    await hasta('se abre otra vez la página de pago', () => abiertas.length > antes, 30000);
    ok('5. Si le rechazan el pago, el portal le ofrece el segundo intento y vuelve a abrir la página de pago');

    // 6) Corte breve: el WiFi no está listo al elegir el plan, y otra vez al tocar «Pagar en línea». El cliente no repite nada.
    const filtro = async (listo) => { rt.sinFiltro = !listo; await ack('payment_access=' + (listo ? 'ready&pf=ligero' : 'configuration')); assert.equal((await api('/api/vouchers/trial/access')).ready, listo); };
    const MAC4 = 'AA:BB:CC:11:22:77', ordenes = async () => (await store.runQuery({ from: [{ collectionId: 'payment_orders' }], limit: 50 })).filter((o) => o.client_mac === MAC4).length;
    rt.mac = MAC4; rt.active = null; await ev('localStorage.clear()'); const previas = abiertas.length; await filtro(false);
    await cdp('Page.navigate', { url: `${PORTAL}?mac=${encodeURIComponent(MAC4)}&ip=192.168.20.59&link-login=${encodeURIComponent(ROUTER)}` });
    await hasta('aparece el botón de compra', visible('btnAbrirWompiDirecto')); await ev("document.getElementById('btnAbrirWompiDirecto').click()");
    await hasta('aparece el plan', "!!document.querySelector('#wompiModalPlansList .wompi-picker-item')"); await ev("document.querySelector('#wompiModalPlansList .wompi-picker-item').click()");
    await hasta('el portal avisa que espera al WiFi', "/se está preparando para el pago/.test((document.getElementById('wompiLoadingMsg')||{}).textContent||'')");
    await sleep(6000); assert.equal(await ordenes(), 0, 'mientras espera no crea la orden: sus 5 minutos no corren'); await filtro(true);
    await hasta('la orden queda lista sola', visible('btnWompiCheckout')); assert.equal(await ordenes(), 1);
    await filtro(false); await ev("document.getElementById('btnWompiCheckout').click()");
    await hasta('avisa que sigue solo', "/seguimos solos/.test(document.getElementById('checkoutAccessNotice').textContent)");
    await sleep(2000); assert.equal(abiertas.length, previas, 'no abre el pago mientras espera: ' + abiertas.join(' ')); await filtro(true);
    await hasta('se abre la página de pago sin otro toque', () => abiertas.length > previas, 30000); assert.equal(await ordenes(), 1, 'una sola orden');
    ok('6. Si el WiFi se interrumpe un momento, el portal espera y abre el pago solo, con una sola orden');

    // 7) El panel sabe hasta dónde llegó cada intento, sin datos del cliente.
    assert.equal((await api('/api/payments/wompi/attempts')).estado, 401, 'solo el dueño');
    const pasos = async (mac) => { const o = (await store.runQuery({ from: [{ collectionId: 'payment_orders' }], limit: 50 })).filter((x) => x.client_mac === mac).pop(); return store.getDoc('/payment_steps/' + encodeURIComponent(o.reference)); };
    await hasta('quedan los pasos', () => { if (!rt.pasos) pasos(MAC4).then((x) => { if (x && x.opened_at) rt.pasos = x; }); return rt.pasos; });
    assert.ok(rt.pasos.requested_at && rt.pasos.denied_at && rt.pasos.access_at); assert.equal(rt.pasos.denied_reason, 'WIFI_NOT_READY');
    const lista = await require('../src/services/payment-steps').recentAttempts(Date.now() + 6 * 60000);
    assert.ok(lista.some((x) => x.result === 'Pagada y con ficha') && lista.some((x) => x.result === 'Abrió la página de pago, pero no pagó'), JSON.stringify(lista));
    assert.doesNotMatch(JSON.stringify(lista), /AA:BB|WSP-|RYT-/);
    await api(`/api/payments/wompi/status/${ref3}?tap=1`); await hasta('queda el toque que el teléfono informa después', () => { store.getDoc('/payment_steps/' + encodeURIComponent(ref3)).then((x) => { rt.toque = x && x.tapped_at; }); return rt.toque; });
    ok('7. Cada intento queda con el paso hasta donde llegó, sin datos del cliente');
    console.log('OK test-portal-pago-wifi');
  } catch (e) { console.error('FALLO', e.message, '| entradas al WiFi:', JSON.stringify(rt.entradas)); process.exitCode = 1; } finally {
    rt.fin = true; await Promise.race([router, sleep(2000)]); ws.close(); nav.kill(); srv.close(); await sleep(700); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error('FALLO', e && e.stack || e); process.exit(1); });
