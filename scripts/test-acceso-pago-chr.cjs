'use strict';
/**
 * Acceso de pago desde el WiFi (cortesía + lista permitida por SNI) en RouterOS 7.25.1 real (CHR). SOLO LABORATORIO.
 * Requiere dos CHR unidos por ether3: "router" (REST 127.0.0.1:18080, hotspot en bridge-hotspot) y "telefono"
 * (REST 127.0.0.1:18081, cliente DHCP del hotspot). Preparación: ~/.local/royota-lab-tests/lab-pago-setup.cjs
 * Ejecutar desde la raíz: node scripts/test-acceso-pago-chr.cjs
 * Usa solo GET públicos a Wompi, al backend de ROYOTA y a sitios de ejemplo (para comprobar el bloqueo).
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const pa = require(path.join(process.cwd(), 'src/services/mikrotik-payment-access'));

const AUTH = 'Basic ' + Buffer.from('chr-test-admin:TestPass!2026').toString('base64');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mk = (port) => async (method, p, body, ms = 120000) => {
  const r = await fetch(`http://127.0.0.1:${port}/rest${p}`, { signal: AbortSignal.timeout(ms), method, headers: { Authorization: AUTH, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const t = await r.text();
  if (!r.ok) { const e = new Error(`${method} ${p} ${r.status} ${t.slice(0, 200)}`); e.body = t; throw e; }
  return t ? JSON.parse(t) : null;
};
const R = mk(18080), P = mk(18081);
const ok = (m) => console.log('OK', m);
const MAC = '52:54:00:BB:00:02';
const CODE = 'PLAB0000001';

async function ackServer() {
  const got = []; const srv = http.createServer((q, s) => { got.push(q.url); s.end('ok'); });
  await new Promise((res) => srv.listen(18899, '0.0.0.0', res));
  return { got, srv, url: 'http://10.0.2.2:18899/api/mikrotik/sync/ack' };
}
// El router de laboratorio no tiene certificado para el servidor local: solo se cambia el esquema de la confirmación.
async function runOnRouter(name, source) {
  for (const s of await R('GET', `/system/script?name=${name}`)) await R('DELETE', `/system/script/${s['.id']}`);
  await R('PUT', '/system/script', { name, source: source.split('check-certificate=yes').join('check-certificate=no'), policy: 'read,write,test' }); // política del script de SYNC
  try { await R('POST', '/system/script/run', { number: name }); return null; } catch (e) { return e.message; }
}
const VOLATILE = /^(cache-used|tx-.*|rx-.*|debug-info|port-number|designated-.*|root-path-cost|edge-port.*|point-to-point-port|sending-rstp|learning|forwarding|role|\.id|\.nextid|bytes|packets|invalid|running|dynamic|uptime|last-.*|next-run|run-count|expires-after|status|hits|available|used|inactive|active|actual-.*)$/;
const TABLES = ['/ip/firewall/filter', '/ip/firewall/nat', '/ip/firewall/mangle', '/ip/firewall/address-list', '/ip/route', '/ip/address', '/ip/dhcp-server', '/ip/dhcp-server/network',
  '/interface/bridge', '/interface/bridge/port', '/ip/hotspot', '/ip/hotspot/profile', '/ip/hotspot/walled-garden', '/ip/pool', '/ip/dns', '/ip/hotspot/user/profile', '/ip/hotspot/ip-binding'];
async function snapshot() {
  const o = {};
  for (const t of TABLES) {
    const rows = await R('GET', t);
    o[t] = (Array.isArray(rows) ? rows : [rows])
      .filter((r) => r.dynamic !== 'true' && !/^(royota-checkout|royota-mark)/.test(r.name || '') && !/ROYOTA checkout/.test(r.comment || '') && !/^ROYOTA courtesy dns/.test(r.comment || '') && !/^royota-(checkout|mark)/.test(r.chain || '') && r.list !== 'royota-checkout')
      .map((r) => JSON.stringify(Object.keys(r).filter((k) => !VOLATILE.test(k)).sort().map((k) => [k, r[k]]))).sort();
  }
  return o;
}
function snapDiff(x, y) {
  const out = [];
  for (const t of Object.keys(x)) {
    if (JSON.stringify(x[t]) === JSON.stringify(y[t])) continue;
    const A = x[t].map((r) => new Map(JSON.parse(r))), B = y[t].map((r) => new Map(JSON.parse(r)));
    for (let i = 0; i < Math.max(A.length, B.length); i++) {
      const ks = new Set([...(A[i] || []).keys?.() ?? [], ...(B[i] || []).keys?.() ?? []]);
      for (const k of ks) if ((A[i] || new Map()).get(k) !== (B[i] || new Map()).get(k)) out.push(`${t}[${i}].${k}: ${String((A[i] || new Map()).get(k)).slice(0, 40)} -> ${String((B[i] || new Map()).get(k)).slice(0, 40)}`);
    }
  }
  return out.join(' | ');
}
async function fetchFromPhone(url, extra = {}) {
  const t = Date.now();
  try {
    const r = await P('POST', '/tool/fetch', { url, mode: url.startsWith('https') ? 'https' : 'http', 'check-certificate': 'no', output: 'user', 'idle-timeout': '10s', ...extra }, 90000);
    return { reached: true, code: (r.find((x) => x.code) || {}).code, ms: Date.now() - t };
  } catch (e) {
    const body = String(e.body || e.message);
    // 4xx/5xx del servidor remoto (p. ej. 422) significan que SÍ se llegó al destino.
    const reached = /Status \d{3}/.test(body);
    return { reached, err: body.replace(/\s+/g, ' ').slice(0, 80), ms: Date.now() - t };
  }
}
async function createCourtesy(a, code = CODE, mac = MAC, seconds = 300) {
  for (const u of await R('GET', `/ip/hotspot/user?name=${code}`)) await R('DELETE', `/ip/hotspot/user/${u['.id']}`);
  const op = { op_id: `CHECKOUT_${code}`, code, mac, expires_at: new Date(Date.now() + seconds * 1000).toISOString() };
  const script = pa.buildCheckoutUser(op, a.url, '');
  assert.ok(script, 'buildCheckoutUser devolvió un script');
  assert.equal(await runOnRouter('lab-pa-user', script), null);
}
const phoneLogin = (code) => fetchFromPhone('http://10.5.50.1/login', { 'http-method': 'post', 'http-data': `username=${code}&password=${code}` });
const ruleCount = async () => ({
  filter: (await R('GET', '/ip/firewall/filter')).filter((r) => /^ROYOTA checkout/.test(r.comment || '')).length,
  mangle: (await R('GET', '/ip/firewall/mangle')).filter((r) => /^ROYOTA checkout/.test(r.comment || '')).length,
});

(async () => {
  const a = await ackServer();
  const lastAck = () => (a.got[a.got.length - 1] || '').replace(/^.*payment_access=/, '');
  const plan = pa.buildChainRules();

  // 0) Estado limpio de ROYOTA y fotografía de la configuración existente.
  assert.equal(await runOnRouter('lab-pa-rb', pa.buildPaymentAccessRollback(a.url, '')), null); await sleep(2500);
  const before = await snapshot();
  const n0 = await ruleCount(); assert.deepEqual(n0, { filter: 0, mangle: 0 });

  // 1) Instalación por script del SYNC: confirmación real.
  assert.equal(await runOnRouter('lab-pa-install', pa.buildPaymentAccessInstall(a.url, '')), null); await sleep(3000);
  assert.equal(lastAck(), 'ready');
  let n1 = await ruleCount(); assert.equal(n1.filter, plan.filterTotal + 1); assert.equal(n1.mangle, plan.mangleTotal + 1);
  const fw = (await R('GET', '/ip/firewall/filter')).filter((r) => r.chain === 'forward' && r.dynamic !== 'true');
  assert.equal(fw[0].comment, 'ROYOTA checkout filter v2'); assert.equal(fw[0].action, 'jump');
  const dnsR = (await R('GET', '/ip/firewall/filter')).filter((r) => /^ROYOTA courtesy dns v2/.test(r.comment || ''));
  assert.equal(dnsR.length, 3, 'reglas de límite DNS para cortesía (udp limitado, udp resto, tcp)'); assert.ok(dnsR.every((r) => r.chain === 'input'));
  assert.equal((await R('GET', '/ip/firewall/filter')).filter((r) => r.chain === 'input' && r.dynamic !== 'true')[0].comment, 'ROYOTA courtesy dns v2 1', 'las reglas DNS van antes de las del router');
  assert.ok((await R('GET', '/ip/firewall/filter')).some((r) => /^royota-checkout-/.test(r.chain || '') && r['connection-limit'] === '100,32'), 'límite de conexiones por usuario de cortesía');
  const afterInstall = await snapshot();
  assert.ok(JSON.stringify(afterInstall) === JSON.stringify(before), 'la configuración existente no cambia: ' + snapDiff(before, afterInstall));
  ok('1. Instalación por script SYNC: confirmación "ready" real; solo objetos ROYOTA nuevos; configuración existente idéntica');

  // 2) Idempotencia y cambio de lista.
  const chainBefore = (await R('GET', '/ip/firewall/filter?comment=ROYOTA checkout filter v2'))[0]['jump-target'];
  assert.equal(await runOnRouter('lab-pa-install', pa.buildPaymentAccessInstall(a.url, '')), null); await sleep(2500);
  assert.equal(lastAck(), 'ready'); assert.deepEqual(await ruleCount(), n1);
  assert.equal((await R('GET', '/ip/firewall/filter?comment=ROYOTA checkout filter v2'))[0]['jump-target'], chainBefore);
  process.env.PAYMENT_ACCESS_EXTRA_HOSTS = 'pagos.ejemplo-banco.com.co';
  assert.equal(await runOnRouter('lab-pa-install', pa.buildPaymentAccessInstall(a.url, '')), null); await sleep(3000);
  assert.equal(lastAck(), 'ready'); const n2 = await ruleCount(); assert.equal(n2.mangle, n1.mangle + 1);
  assert.notEqual((await R('GET', '/ip/firewall/filter?comment=ROYOTA checkout filter v2'))[0]['jump-target'], chainBefore);
  delete process.env.PAYMENT_ACCESS_EXTRA_HOSTS;
  assert.equal(await runOnRouter('lab-pa-install', pa.buildPaymentAccessInstall(a.url, '')), null); await sleep(3000);
  assert.equal(lastAck(), 'ready'); assert.deepEqual(await ruleCount(), n1);
  ok('2. Reinstalar no duplica reglas; al cambiar la lista se cambia de cadena sin dejar restos y sigue "ready"');

  // 3) Cortesía: solo pago. Antes de entrar no hay acceso; con la cortesía pasan Wompi y el portal; nada más.
  await createCourtesy(a);
  const u = (await R('GET', `/ip/hotspot/user?name=${CODE}`))[0];
  assert.equal(u.profile, 'royota-checkout'); assert.match(u['limit-uptime'], /^(5m|4m[45]\d?s)$/); assert.equal(u['mac-address'], MAC);
  // El laboratorio es lento (CPU emulada): se resuelven los nombres ANTES de entrar para que los minutos de cortesía no se gasten en DNS en frío.
  for (const h of ['checkout.wompi.co', 'api.wompi.co', 'royota-bot.onrender.com', 'www.youtube.com', 'www.facebook.com', 'www.tiktok.com', 'www.google.com', 'www.wikipedia.org', 'speed.hetzner.de', 'example.com']) await P('POST', '/resolve', { 'domain-name': h }, 30000).catch(() => null);
  const login = await phoneLogin(CODE); assert.equal(login.code, '200', 'login: ' + JSON.stringify(login));
  assert.equal((await R('GET', '/ip/hotspot/active')).filter((x) => x.user === CODE).length, 1);
  const allowed = { wompi_checkout: 'https://checkout.wompi.co/p/', wompi_api: 'https://api.wompi.co/v1/merchants/pub_prod_x', portal_api: 'https://royota-bot.onrender.com/api/health' };
  for (const [k, url] of Object.entries(allowed)) { const r = await fetchFromPhone(url); assert.ok(r.reached, `${k} debe pasar: ${JSON.stringify(r)}`); }
  const blocked = { http80: 'http://example.com/', youtube: 'https://www.youtube.com/', facebook: 'https://www.facebook.com/', tiktok: 'https://www.tiktok.com/', google: 'https://www.google.com/', wikipedia: 'https://www.wikipedia.org/', descarga: 'https://speed.hetzner.de/100MB.bin' };
  for (const [k, url] of Object.entries(blocked)) { const r = await fetchFromPhone(url, { 'idle-timeout': '5s' }); assert.ok(!r.reached, `${k} debe bloquearse: ${JSON.stringify(r)}`); }
  assert.equal((await R('GET', '/ip/hotspot/active')).filter((x) => x.user === CODE).length, 1, 'la cortesía seguía vigente durante la matriz (si no, un bloqueo no prueba nada)');
  const ping = await P('POST', '/ping', { address: '8.8.8.8', count: '2', interval: '1s' }, 60000).catch(() => []);
  assert.ok(!ping.some((x) => Number(x.received) > 0 && x.time), 'ICMP bloqueado');
  ok('3. Cortesía: pasan Wompi y el portal; YouTube, Facebook, TikTok, Google, Wikipedia, descargas, HTTP 80 e ICMP quedan bloqueados');

  // 4) La cortesía vence a los 5 minutos y el tráfico de pago también deja de pasar.
  const t0 = Date.now(); let ended = false;
  while (Date.now() - t0 < 560000) { if (!(await R('GET', '/ip/hotspot/active')).some((x) => x.user === CODE)) { ended = true; break; } await sleep(10000); }
  assert.ok(ended, 'la sesión de cortesía terminó por límite de tiempo');
  let after; for (let i = 0; i < 4; i++) { after = await fetchFromPhone('https://checkout.wompi.co/p/', { 'idle-timeout': '8s' }); if (!after.reached) break; await sleep(5000); }
  assert.ok(!after.reached, 'sin cortesía vigente no hay acceso a Wompi: ' + JSON.stringify(after));
  ok('4. La cortesía termina a los 5 minutos y el acceso a Wompi se corta');

  // 5) Un usuario con ficha normal conserva internet completo (el filtro solo afecta al perfil de cortesía).
  for (const x of await R('GET', '/ip/hotspot/user?name=FICHAREAL01')) await R('DELETE', `/ip/hotspot/user/${x['.id']}`);
  await R('PUT', '/ip/hotspot/user', { name: 'FICHAREAL01', password: 'FICHAREAL01', profile: '1 Hora Basico', 'mac-address': MAC });
  assert.equal((await phoneLogin('FICHAREAL01')).code, '200');
  const free = await fetchFromPhone('https://www.wikipedia.org/'); assert.ok(free.reached, 'una ficha normal navega: ' + JSON.stringify(free));
  for (const x of await R('GET', '/ip/hotspot/active')) await R('DELETE', `/ip/hotspot/active/${x['.id']}`);
  ok('5. Una ficha normal conserva internet completo');

  // 6) El estado "ready" depende de la configuración real: se rompe algo y deja de confirmarse.
  const jump = (await R('GET', '/ip/firewall/filter?comment=ROYOTA checkout filter v2'))[0];
  await R('PATCH', `/ip/firewall/filter/${jump['.id']}`, { disabled: 'yes' });
  assert.equal(await runOnRouter('lab-pa-probe', pa.buildPaymentAccessProbe(a.url, '')), null); await sleep(2500);
  assert.equal(lastAck(), 'configuration'); await R('PATCH', `/ip/firewall/filter/${jump['.id']}`, { disabled: 'no' });
  const mk1 = (await R('GET', '/ip/firewall/mangle')).find((r) => /tls-host/.test(JSON.stringify(r)) || r['tls-host']);
  await R('DELETE', `/ip/firewall/mangle/${mk1['.id']}`);
  assert.equal(await runOnRouter('lab-pa-probe', pa.buildPaymentAccessProbe(a.url, '')), null); await sleep(2500);
  assert.equal(lastAck(), 'configuration');
  const ft = await R('PUT', '/ip/firewall/filter', { chain: 'forward', action: 'fasttrack-connection', 'connection-state': 'established,related', comment: 'lab-fasttrack' });
  assert.equal(await runOnRouter('lab-pa-probe', pa.buildPaymentAccessProbe(a.url, '')), null); await sleep(2500);
  assert.equal(lastAck(), 'fasttrack'); await R('DELETE', `/ip/firewall/filter/${ft['.id']}`);
  assert.equal(await runOnRouter('lab-pa-install', pa.buildPaymentAccessInstall(a.url, '')), null); await sleep(3000);
  assert.equal(await runOnRouter('lab-pa-probe', pa.buildPaymentAccessProbe(a.url, '')), null); await sleep(2500);
  assert.equal(lastAck(), 'ready');
  ok('6. "ready" solo con la configuración real completa: filtro apagado, regla de marca borrada o FastTrack → no listo; reinstalar lo repara');

  // 7) Reversión específica: vuelve exactamente a la configuración anterior.
  await createCourtesy(a, 'PLAB0000002', '52:54:00:BB:00:09');
  assert.equal(await runOnRouter('lab-pa-rb', pa.buildPaymentAccessRollback(a.url, '')), null); await sleep(3000);
  assert.equal(lastAck(), 'removed'); assert.deepEqual(await ruleCount(), { filter: 0, mangle: 0 });
  assert.equal((await R('GET', '/ip/hotspot/user?name=PLAB0000002')).length, 0);
  { const fin = await snapshot(); assert.ok(JSON.stringify(fin) === JSON.stringify(before), 'configuración idéntica: ' + snapDiff(before, fin)); }
  assert.equal((await R('GET', '/ip/hotspot/user?name=FICHAREAL01')).length, 1, 'las fichas no se tocan');
  ok('7. Reversión específica: sin restos ROYOTA, configuración idéntica a la original, fichas intactas');

  a.srv.close(); console.log('OK test-acceso-pago-chr'); setTimeout(() => process.exit(0), 300);
})().catch((e) => { console.error('FALLO:', e.message); process.exit(1); });
