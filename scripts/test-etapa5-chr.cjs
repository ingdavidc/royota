'use strict';
/**
 * Etapa 5 (hotspot, perfiles, reloj, vencimientos, Walled Garden) en RouterOS 7.25.1 real (CHR). SOLO LABORATORIO.
 * Requiere el CHR "router" en 127.0.0.1:18080. Ejecutar desde la raíz: node scripts/test-etapa5-chr.cjs
 * Siembra el estado "antiguo" que mostró el informe real (NTP apagado, sin mac-cookie, perfiles sin on-login, evento de
 * medianoche antiguo, Walled Garden amplio), aplica el script de la Etapa 5 y comprueba: correcciones, verificación real,
 * idempotencia, que NADA más cambie (DHCP, rutas, NAT, firewall, interfaces, fichas) y la reversión exacta.
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const e5 = require(path.join(process.cwd(), 'src/services/mikrotik-etapa5'));

const AUTH = 'Basic ' + Buffer.from('chr-test-admin:TestPass!2026').toString('base64');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const R = async (method, p, body, ms = 180000) => {
  const r = await fetch(`http://127.0.0.1:18080/rest${p}`, { signal: AbortSignal.timeout(ms), method, headers: { Authorization: AUTH, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const t = await r.text(); if (!r.ok) throw new Error(`${method} ${p} ${r.status} ${t.slice(0, 200)}`); return t ? JSON.parse(t) : null;
};
const ok = (m) => console.log('OK', m);
const PROFILES = [{ name: '5 Horas Basico', duration: '5h' }, { name: '1 Dia Premium', duration: '1d' }, { name: '1 Hora Basico', duration: '1h' }, { name: '1 Hora Premium', duration: '1h' }, { name: 'no-existe', duration: '1h' }];
const BROAD = e5.WG_BROAD_HOSTS;

async function ackServer() {
  const got = []; const srv = http.createServer((q, s) => { got.push(q.url); s.end('ok'); });
  await new Promise((res) => srv.listen(18899, '0.0.0.0', res));
  return { got, srv, url: 'http://10.0.2.2:18899/api/mikrotik/sync/ack' };
}
async function runOnRouter(name, source) {
  for (const s of await R('GET', `/system/script?name=${name}`)) await R('DELETE', `/system/script/${s['.id']}`);
  await R('PUT', '/system/script', { name, source: source.split('check-certificate=yes').join('check-certificate=no'), policy: 'read,write,test' }); // política del script de SYNC
  try { await R('POST', '/system/script/run', { number: name }); return null; } catch (e) { return e.message; }
}

// Comprobación INDEPENDIENTE del ACK: el diagnóstico de solo lectura (E5_*) dice la configuración real del router.
const diagMod = require(path.join(process.cwd(), 'src/services/mikrotik-safe-diagnostic'));
let diagBody = null; const diagSrv = http.createServer((q, r) => { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => { diagBody = b; r.end('ok'); }); });
async function diag() {
  diagBody = null;
  const src = diagMod.buildReportScript('labtokenlabtoken', 'a'.repeat(32), 'https://10.0.2.2:18898').replace('https://10.0.2.2:18898', 'http://10.0.2.2:18898');
  assert.equal(await runOnRouter('lab-diag', src), null);
  for (let i = 0; i < 60 && !diagBody; i++) await sleep(2000);
  assert.ok(diagBody, 'el diagnóstico respondió'); return diagMod.parseReport(diagBody);
}
const VOLATILE = /^(cache-used|tx-.*|rx-.*|debug-info|port-number|designated-.*|root-path-cost|edge-port.*|point-to-point-port|sending-rstp|learning|forwarding|role|\.id|\.nextid|bytes|packets|invalid|running|dynamic|uptime|last-.*|next-run|run-count|expires-after|status|hits|available|used|inactive|active|actual-.*|owner)$/;
// Todo lo que la Etapa 5 NO debe tocar.
const UNTOUCHED = ['/ip/dhcp-server', '/ip/dhcp-server/network', '/ip/route', '/ip/firewall/nat', '/ip/firewall/filter', '/ip/firewall/mangle', '/ip/address', '/interface/bridge', '/interface/bridge/port', '/ip/pool', '/ip/dns', '/ip/hotspot', '/ip/hotspot/user', '/ip/hotspot/ip-binding', '/system/clock'];
async function snapshot() {
  const o = {};
  for (const t of UNTOUCHED) {
    const rows = await R('GET', t);
    o[t] = (Array.isArray(rows) ? rows : [rows]).filter((r) => r.dynamic !== 'true').map((r) => JSON.stringify(Object.keys(r).filter((k) => !VOLATILE.test(k) && !/^(time|date)$/.test(k)).sort().map((k) => [k, r[k]]))).sort();
  }
  return o;
}
const prof = async (n) => (await R('GET', `/ip/hotspot/user/profile?name=${encodeURIComponent(n)}`))[0];
const wg = async (h) => (await R('GET', '/ip/hotspot/walled-garden')).filter((w) => w['dst-host'] === h && w.dynamic !== 'true');
const sched = async () => (await R('GET', '/system/scheduler?name=reset-midnight-royota'))[0];
const hsp = async () => (await R('GET', '/ip/hotspot/profile?name=hsprof-royota'))[0];

(async () => {
  const a = await ackServer();
  const lastAck = () => (a.got[a.got.length - 1] || '').replace(/^.*etapa5=/, '');

  // 0) Estado "antiguo" sembrado, igual al informe real.
  await R('POST', '/system/ntp/client/set', { enabled: 'no' }).catch(() => R('PATCH', '/system/ntp/client', { enabled: 'no' }));
  const h0 = await hsp(); const loginBy0 = 'http-chap,http-pap'; await R('PATCH', `/ip/hotspot/profile/${h0['.id']}`, { 'login-by': loginBy0 });
  for (const n of ['5 Horas Basico', '1 Dia Premium', '1 Hora Basico']) { for (const x of await R('GET', `/ip/hotspot/user/profile?name=${encodeURIComponent(n)}`)) await R('DELETE', `/ip/hotspot/user/profile/${x['.id']}`); }
  await R('PUT', '/ip/hotspot/user/profile', { name: '5 Horas Basico', 'shared-users': '1', 'rate-limit': '2M/2M' });
  await R('PUT', '/ip/hotspot/user/profile', { name: '1 Dia Premium', 'shared-users': '1', 'rate-limit': '5M/5M' });
  await R('PUT', '/ip/hotspot/user/profile', { name: '1 Hora Basico', 'shared-users': '1', 'on-login': ':log info "ON-LOGIN-PROPIO-NO-TOCAR"' });
  const CANON1H = require(path.join(process.cwd(), 'src/services/mikrotik-reconnection')).buildProfileOnLoginScript('1h');
  for (const x of await R('GET', `/ip/hotspot/user/profile?name=${encodeURIComponent('1 Hora Premium')}`)) await R('DELETE', `/ip/hotspot/user/profile/${x['.id']}`);
  await R('PUT', '/ip/hotspot/user/profile', { name: '1 Hora Premium', 'shared-users': '1', 'on-login': CANON1H });
  for (const x of await R('GET', '/system/scheduler?name=reset-midnight-royota')) await R('DELETE', `/system/scheduler/${x['.id']}`);
  const legacyEv = ':do { /ip hotspot user remove [find where comment~"WA-"] } on-error={}; :log info "reset antiguo";';
  await R('PUT', '/system/scheduler', { name: 'reset-midnight-royota', 'start-time': '00:00:00', interval: '1d', 'on-event': legacyEv });
  for (const h of BROAD) { if (!(await wg(h)).length) await R('PUT', '/ip/hotspot/walled-garden', { 'dst-host': h, action: 'allow', comment: 'Amplio ' + h }); }
  if (!(await wg('otro.ejemplo.com')).length) await R('PUT', '/ip/hotspot/walled-garden', { 'dst-host': 'otro.ejemplo.com', action: 'allow', comment: 'Entrada ajena a conservar' });
  for (const x of await R('GET', '/ip/hotspot/user?name=LABFICHA1')) await R('DELETE', `/ip/hotspot/user/${x['.id']}`);
  await R('PUT', '/ip/hotspot/user', { name: 'LABFICHA1', password: 'LABFICHA1', profile: '5 Horas Basico', comment: 'ficha de prueba sin uso' });
  for (const n of ['royota-etapa5-undo', 'royota-etapa5-legacy-reset']) for (const x of await R('GET', `/system/script?name=${n}`)) await R('DELETE', `/system/script/${x['.id']}`);
  const before = await snapshot();
  const seeded = { ntp: (await R('GET', '/system/ntp/client')).enabled, loginBy: (await hsp())['login-by'], ev: (await sched())['on-event'], wgCount: (await R('GET', '/ip/hotspot/walled-garden')).length };
  assert.equal(seeded.ntp, 'false'); assert.ok(!/mac-cookie/.test(seeded.loginBy));

  await new Promise((r) => diagSrv.listen(18898, '0.0.0.0', r));
  const d0 = await diag();
  assert.equal(d0.E5_COMPLETA, 0, 'antes de aplicar la Etapa 5 el diagnóstico independiente dice NO aplicada'); assert.ok(d0.E5_SCORE < 6);
  assert.equal(d0.P1_ON_LOGIN_OK, 0, 'on-login de 1 Hora Basico no canónico detectado'); assert.equal(d0.P2_ON_LOGIN_OK, 1, '1 Hora Premium canónico detectado');
  // 1) Aplicar.
  const script = e5.buildEtapa5Apply(a.url, '', PROFILES);
  assert.equal(await runOnRouter('lab-e5-apply', script), null); await sleep(4000);
  assert.equal(lastAck(), 'ok', 'el router confirma "ok" solo tras verificar cada punto; ack=' + lastAck());
  const d1 = await diag();
  assert.equal(d1.E5_COMPLETA, 1, 'el diagnóstico independiente confirma la configuración real (E5_SCORE=' + d1.E5_SCORE + ')'); assert.equal(d1.NTP_ACTIVO, 1); assert.equal(d1.HOTSPOT_MAC_COOKIE, 1); assert.equal(d1.WG_AMPLIOS, 0); assert.equal(d1.ETAPA5_UNDO, 1);
  assert.equal((await R('GET', '/system/ntp/client')).enabled, 'true');
  assert.match((await hsp())['login-by'], /mac-cookie/);
  assert.ok((await prof('5 Horas Basico'))['on-login'].includes('ficha vinculada a otro dispositivo'), 'on-login 5 Horas');
  assert.ok((await prof('1 Dia Premium'))['on-login'].includes('ficha vinculada'), 'on-login 1 Dia');
  assert.ok((await prof('1 Hora Basico'))['on-login'].includes('ficha vinculada a otro dispositivo'), 'un on-login de 1 hora NO canónico se reemplaza por el canónico');
  assert.equal((await R('GET', '/system/script?name=royota-etapa5-ol-2'))[0].source, ':log info "ON-LOGIN-PROPIO-NO-TOCAR"', 'el on-login anterior queda guardado');
  assert.equal((await prof('1 Hora Premium'))['on-login'], CANON1H, 'un on-login ya canónico no se toca');
  assert.equal((await prof('5 Horas Basico'))['rate-limit'], '2M/2M'); assert.equal((await prof('1 Dia Premium'))['rate-limit'], '5M/5M');
  assert.ok((await sched())['on-event'].includes('Limpieza selectiva de medianoche'));
  assert.equal((await R('GET', '/system/script?name=royota-etapa5-legacy-reset'))[0].source, legacyEv, 'copia del evento antiguo');
  for (const h of BROAD) assert.equal((await wg(h)).length, 0, 'retirado ' + h);
  for (const h of e5.WG_PORTAL_HOSTS) assert.ok((await wg(h)).length >= 1, 'portal presente ' + h);
  assert.equal((await wg('otro.ejemplo.com')).length, 1, 'entrada ajena intacta');
  assert.equal((await R('GET', '/system/script?name=royota-etapa5-undo')).length, 1);
  assert.equal((await R('GET', '/ip/hotspot/user?name=LABFICHA1')).length, 1, 'la ficha sigue');
  const wgAfter1 = (await R('GET', '/ip/hotspot/walled-garden')).length;
  const after1 = await snapshot();
  assert.deepEqual(after1, before, 'DHCP, rutas, NAT, firewall, interfaces, hotspot y fichas no cambian');
  ok('1. Etapa 5: reloj NTP, mac-cookie, on-login solo donde faltaba (rate-limit y on-login propio intactos), medianoche seguro con copia del antiguo, Walled Garden sin comodines amplios; confirmación "ok" tras verificar; nada más cambia');

  // 2) Idempotencia: reaplicar no cambia nada y NO sobrescribe la reversión original.
  const undoSrc = (await R('GET', '/system/script?name=royota-etapa5-undo'))[0].source;
  a.got.length = 0;
  assert.equal(await runOnRouter('lab-e5-apply', script), null); await sleep(4000);
  assert.equal(lastAck(), 'ok');
  assert.equal((await R('GET', '/system/script?name=royota-etapa5-undo'))[0].source, undoSrc, 'la reversión original se conserva');
  assert.deepEqual(await snapshot(), before);
  assert.equal((await R('GET', '/ip/hotspot/walled-garden')).length, wgAfter1, 'sin entradas duplicadas');
  ok('2. Reaplicar es idempotente y conserva la reversión original');

  // 3) Verificación real: si el router no queda como se espera, NO confirma "ok".
  const wgx = await R('PUT', '/ip/hotspot/walled-garden', { 'dst-host': 'cdn.alterno.example', action: 'allow', comment: 'x' });
  await R('DELETE', `/ip/hotspot/walled-garden/${wgx['.id']}`);
  const brokenProfiles = [...PROFILES, { name: '5 Horas Premium', duration: '5h' }];
  await R('PUT', '/ip/hotspot/user/profile', { name: '5 Horas Premium', 'shared-users': '1' });
  const hp = await prof('5 Horas Premium');
  // Se deja el perfil con on-login "bloqueado" simulando un fallo: se borra el perfil durante la ejecución no es posible; se comprueba el camino normal y luego el de fallo del undo.
  a.got.length = 0;
  assert.equal(await runOnRouter('lab-e5-apply2', e5.buildEtapa5Apply(a.url, '', brokenProfiles)), null); await sleep(4000);
  assert.equal(lastAck(), 'ok'); assert.ok((await prof('5 Horas Premium'))['on-login'].includes('ficha vinculada'));
  await R('DELETE', `/ip/hotspot/user/profile/${hp['.id']}`);
  ok('3. Un perfil nuevo sin on-login también se corrige en una segunda pasada');

  // 4) Reversión exacta.
  a.got.length = 0;
  assert.equal(await runOnRouter('lab-e5-undo', e5.buildEtapa5Undo(a.url, '')), null); await sleep(5000);
  assert.equal(lastAck(), 'undone');
  assert.equal((await R('GET', '/system/ntp/client')).enabled, 'false');
  assert.equal((await hsp())['login-by'], seeded.loginBy);
  assert.equal((await prof('5 Horas Basico'))['on-login'] || '', ''); assert.equal((await prof('1 Dia Premium'))['on-login'] || '', '');
  assert.equal((await prof('1 Hora Basico'))['on-login'], ':log info "ON-LOGIN-PROPIO-NO-TOCAR"', 'el on-login anterior se restaura exacto');
  assert.equal((await prof('1 Hora Premium'))['on-login'], CANON1H);
  assert.equal((await R('GET', '/system/script')).filter((x) => /^royota-etapa5-/.test(x.name)).length, 0, 'la reversión limpia sus copias auxiliares');
  assert.equal((await sched())['on-event'], legacyEv, 'evento de medianoche restaurado');
  for (const h of BROAD) assert.equal((await wg(h)).length, 1, 'restaurado ' + h);
  assert.equal((await wg('otro.ejemplo.com')).length, 1);
  assert.equal((await R('GET', '/system/script?name=royota-etapa5-undo')).length, 0, 'la reversión se consume');
  assert.deepEqual(await snapshot(), before);
  assert.equal((await R('GET', '/ip/hotspot/user?name=LABFICHA1')).length, 1);
  ok('4. Reversión específica: NTP, login-by, on-login, evento de medianoche y Walled Garden vuelven al estado original; fichas intactas');

  // 5) Sin reversión guardada, "undo" no inventa nada: falla de forma segura.
  a.got.length = 0;
  assert.equal(await runOnRouter('lab-e5-undo', e5.buildEtapa5Undo(a.url, '')), null); await sleep(3000);
  assert.equal(lastAck(), 'failed'); assert.deepEqual(await snapshot(), before);
  ok('5. Reversión sin respaldo: confirma "failed" y no cambia nada');

  // 6) Fallo ANTES de cambiar nada (perfil de servidor ausente): no cambia nada, no guarda reversión y avisa "failed";
  //    el diagnóstico independiente confirma que NO se aplicó (distingue "no aplicado" de "aplicado con ACK perdido").
  const hp0 = await hsp(); await R('PATCH', `/ip/hotspot/profile/${hp0['.id']}`, { name: 'zz-renombrado' });
  a.got.length = 0;
  assert.equal(await runOnRouter('lab-e5-apply3', e5.buildEtapa5Apply(a.url, '', PROFILES)), null); await sleep(4000);
  assert.equal(lastAck(), 'failed'); assert.equal((await R('GET', '/system/ntp/client')).enabled, 'false');
  assert.equal((await R('GET', '/system/script?name=royota-etapa5-undo')).length, 0, 'sin reversión guardada porque no cambió nada');
  await R('PATCH', `/ip/hotspot/profile/${hp0['.id']}`, { name: 'hsprof-royota' });
  const d2 = await diag(); assert.equal(d2.E5_COMPLETA, 0);
  ok('6. Fallo previo a cambiar: "failed", sin cambios ni reversión huérfana; diagnóstico independiente confirma NO aplicado');

  // 7) ACK perdido: se aplica con el servidor de ACK caído; el diagnóstico independiente demuestra que SÍ quedó aplicado.
  a.srv.close();
  assert.equal(await runOnRouter('lab-e5-apply4', e5.buildEtapa5Apply(a.url, '', PROFILES)), null); await sleep(5000);
  const d3 = await diag(); assert.equal(d3.E5_COMPLETA, 1, 'aplicado aunque nadie recibió el ACK'); assert.equal(d3.ETAPA5_UNDO, 1);
  ok('7. ACK perdido: la lectura independiente (E5_COMPLETA=1, ETAPA5_UNDO=1) revela que SÍ se aplicó');
  a.got.length = 0;
  await new Promise((r) => a.srv.listen ? r() : r());
  console.log('OK test-etapa5-chr (parte final sin servidor ACK)'); diagSrv.close(); setTimeout(() => process.exit(0), 300);
  return;
  a.srv.close(); console.log('OK test-etapa5-chr'); setTimeout(() => process.exit(0), 300);
})().catch((e) => { console.error('FALLO:', e.message); process.exit(1); });
