'use strict';
/**
 * Instalación REMOTA del acceso de pago por Cloud SYNC real (servidor + script de SYNC del router + CHR 7.25.1). SOLO LABORATORIO.
 * Comprueba: armado, instalación por el ciclo de SYNC, confirmación real (ready:true solo tras verificar el router), el estado
 * deja de ser "ready" si la configuración se rompe o si el router deja de confirmar, reparación por reinstalación y reversión.
 * Requiere el CHR "router" en 127.0.0.1:18080 (con scheduler cloud-sync-scheduler y script sync-cloud-vouchers) y los
 * certificados de laboratorio en ~/.local/royota-lab-tests/tls. Ejecutar dentro del Emulator, desde la raíz:
 *   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-acceso-pago-sync-chr.cjs"
 */
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), https = require('node:https'), http = require('node:http');
const { spawn } = require('node:child_process');

assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido');
const ROOT = process.cwd(), TOKEN = 'chrlab-sync-token-32-chars-minimum', PORT = 18787, B = `http://127.0.0.1:${PORT}`;
const TLS = path.join(os.homedir(), '.local', 'royota-lab-tests', 'tls');
const CHR = 'http://127.0.0.1:18080/rest', AUTH = 'Basic ' + Buffer.from('chr-test-admin:TestPass!2026').toString('base64');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function rest(method, p, body, ms = 120000) {
  const r = await fetch(CHR + p, { signal: AbortSignal.timeout(ms), method, headers: { Authorization: AUTH, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const t = await r.text(); if (!r.ok) throw new Error(`${method} ${p} ${r.status} ${t.slice(0, 200)}`); return t ? JSON.parse(t) : null;
}
const ok = (m) => console.log('OK', m);

// Script de SYNC del router: se toma del propio código del servidor (plantilla `scriptCmd`).
function syncScriptSource() {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/mikrotik.js'), 'utf8').replace(/\r\n/g, '\n');
  const line = src.split('\n').find((l) => l.includes('const scriptCmd = `'));
  const tpl = line.slice(line.indexOf('`'), line.lastIndexOf('`') + 1);
  const cmd = new Function('apiUrl', 'tokenPlaceholder', `return ${tpl};`)('https://10.0.2.2:18600', TOKEN);
  return cmd.slice(cmd.indexOf('source="') + 8, cmd.indexOf('"\n\n/system scheduler')).replace(/\\r\\n/g, '\r\n').replace(/\\"/g, '"').replace(/\\\$/g, '$');
}

let proc, log = '';
async function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'royota-pa-'));
  const e = { ...process.env, NODE_ENV: 'production', PORT: String(PORT), DB_PATH: path.join(dir, 'f.db'), RENDER_EXTERNAL_URL: 'https://10.0.2.2:18600', MIKROTIK_CLOUD_SYNC_ONLY: 'true', MIKROTIK_MOCK: 'false',
    JWT_SECRET: 'chrlab-jwt-secret-min-32-characters-long', ADMIN_USER: 'admin', ADMIN_PASS: 'ChrLab!2026', MIKROTIK_SYNC_TOKEN: TOKEN, FIREBASE_SERVICE_ACCOUNT: '', FIREBASE_PROJECT_ID: 'demo-royota-lab',
    WHATSAPP_ENABLED: 'false', ALERT_ENABLED: 'false', GEMINI_API_KEY: '', ENABLE_LIVE_WOMPI_PAYMENTS: 'false', ENABLE_PAYMENT_ACCESS_INSTALL: 'true', ENABLE_PAYMENT_ACCESS_PROBE: 'true', ENABLE_ETAPA5_INSTALL: 'true', ENABLE_CANALB_INSTALL: 'true' };
  proc = spawn('node', ['src/server.js'], { cwd: ROOT, env: e });
  proc.stdout.on('data', (d) => { log += d; }); proc.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/api/payments/wompi/config')).ok) return; } catch { /* arrancando */ } await sleep(1000); }
  throw new Error('el servidor no arrancó ' + log.slice(-1200));
}
// El endpoint público tiene límite por IP (20 cada 5 min): el sondeo del test usa una IP distinta cada vez.
let xi = 0; const access = async () => (await (await fetch(B + '/api/vouchers/trial/access', { headers: { 'X-Forwarded-For': '198.51.100.' + (1 + (xi++ % 250)) } })).json());
async function waitFor(f, secs, what) { const t = Date.now(); while (Date.now() - t < secs * 1000) { if (await f()) return Math.round((Date.now() - t) / 1000); await sleep(2000); } throw new Error('tiempo agotado: ' + what + ' ' + JSON.stringify(await access()) + ' ' + log.slice(-600) + ' RSC: ' + await fetch(B + '/api/mikrotik/sync/vouchers.rsc', { headers: { 'X-Sync-Token': TOKEN } }).then(async (r) => r.status + ' ' + (await r.text()).slice(0, 300).replace(/s+/g, ' ')).catch((e) => e.message) + ' SCHED: ' + JSON.stringify(await rest('GET', '/system/scheduler?name=cloud-sync-scheduler').then((x) => [x[0].disabled, x[0]['run-count']])) + ' SCRIPT: ' + JSON.stringify(await rest('GET', '/system/script?name=sync-cloud-vouchers').then((x) => [x[0]['last-started'], x[0]['run-count'], x[0].policy])) + ' ROUTER: ' + (await rest('GET', '/log').catch(() => [])).filter((x) => !/account|certificate/.test(x.topics) && !/api:chr-test/.test(x.message) && !/^[A-Za-z0-9+/=]{20}/.test(x.message)).slice(-14).map((x) => x.time + ' [' + x.topics + '] ' + x.message.slice(0, 160)).join(' | ')); }
const scrSource = async (n) => ((await rest('GET', '/system/script?name=' + n))[0] || {}).source || '';
const ruleCounts = async () => ({
  filter: (await rest('GET', '/ip/firewall/filter')).filter((r) => /^ROYOTA checkout/.test(r.comment || '')).length,
  mangle: (await rest('GET', '/ip/firewall/mangle')).filter((r) => /^ROYOTA checkout/.test(r.comment || '')).length,
});

(async () => {
  const T = (f) => fs.readFileSync(path.join(TLS, f), 'utf8');
  const proxy = https.createServer({ key: T('srv.key'), cert: T('srv.crt') + T('ca.crt') }, (q, s) => {
    const up = http.request({ host: '127.0.0.1', port: PORT, path: q.url, method: q.method, headers: q.headers }, (r) => { s.writeHead(r.statusCode, r.headers); r.pipe(s); });
    up.on('error', () => { s.writeHead(502); s.end(); }); q.pipe(up);
  });
  await new Promise((r) => proxy.listen(18600, '0.0.0.0', r));
  await rest('PUT', '/file', { name: 'royota-lab-ca.crt', contents: T('ca.crt') }); await sleep(1500);
  await rest('POST', '/certificate/import', { 'file-name': 'royota-lab-ca.crt', passphrase: '' }).catch(() => {});
  const [sched] = await rest('GET', '/system/scheduler?name=cloud-sync-scheduler'), [script] = await rest('GET', '/system/script?name=sync-cloud-vouchers');
  await rest('PATCH', `/system/script/${script['.id']}`, { source: syncScriptSource(), policy: process.env.SYNC_POLICY || 'read,write,test' });
  const sync = (on) => /* on=true: activa el scheduler */ rest('PATCH', `/system/scheduler/${sched['.id']}`, { disabled: on ? 'false' : 'true' });
  // Un ciclo anterior interrumpido deja la variable global de bloqueo en true y el SYNC se salta en silencio: se limpia (solo laboratorio).
  await rest('PUT', '/system/script', { name: 'lab-reset-busy', source: ':global royotaSyncBusy; :set royotaSyncBusy false', policy: 'read,write,test' }).catch(() => {});
  await rest('POST', '/system/script/run', { number: 'lab-reset-busy' });
  await sync(true);

  await boot();
  assert.equal((await access()).ready, false); assert.equal((await access()).state, 'pending');
  ok('0. Estado inicial: ready:false (pending)');

  const login = await (await fetch(B + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'ChrLab!2026' }) })).json();
  assert.ok(login.token); const H = { Authorization: 'Bearer ' + login.token, 'Content-Type': 'application/json' };
  const post = (p, body) => fetch(B + '/api/mikrotik' + p, { method: 'POST', headers: H, body: body === undefined ? undefined : JSON.stringify(body) });

  if (!process.env.SYNC_SOLO_8) { // SYNC_SOLO_8=1: depuración, salta los pasos 1-7 (acceso de pago)
  // 1) Sin armar no se instala nada, aunque el router consulte; con la verificación activa sigue "pending/configuration", nunca "ready".
  await sleep(20000);
  assert.deepEqual(await ruleCounts(), { filter: 0, mangle: 0 }); assert.equal((await access()).ready, false);
  ok('1. Sin autorización explícita (arm) no se instala nada y no hay ready');

  // 2) Armado + ciclo de SYNC: instalación y confirmación real.
  assert.equal((await post('/payment-access/arm')).status, 200);
  const t1 = await waitFor(async () => (await access()).ready === true, 150, 'ready tras instalar');
  const n = await ruleCounts(); assert.ok(n.filter > 3 && n.mangle > 10, JSON.stringify(n));
  assert.equal((await rest('GET', '/ip/firewall/filter')).filter((r) => r.chain === 'forward' && r.dynamic !== 'true')[0].comment, 'ROYOTA checkout filter v2');
  ok(`2. Instalado por el ciclo de SYNC y confirmado por el router en ${t1} s: ready:true (${n.filter} reglas de filtro, ${n.mangle} de mangle)`);

  // 3) El ready se mantiene refrescado por la verificación periódica y es idempotente (sin duplicar reglas).
  const c1 = (await access()).lastConfirmed; await sleep(75000);
  const c2 = (await access()).lastConfirmed; assert.ok(Date.parse(c2) > Date.parse(c1), 'la verificación periódica refresca la confirmación');
  assert.deepEqual(await ruleCounts(), n); assert.equal((await access()).ready, true);
  ok('3. La verificación periódica del router refresca la confirmación sin duplicar reglas');

  // 4) Si alguien rompe la configuración, deja de estar listo (y no se concede cortesía).
  const jump = (await rest('GET', '/ip/firewall/filter?comment=ROYOTA checkout filter v2'))[0];
  await rest('PATCH', `/ip/firewall/filter/${jump['.id']}`, { disabled: 'yes' });
  await waitFor(async () => { const a = await access(); return a.ready === false && a.state === 'configuration'; }, 150, 'deja de estar listo');
  ok('4. Filtro desactivado en el router → ready:false (configuration)');

  // 5) Reparación: se arma de nuevo y la instalación idempotente lo deja listo.
  assert.equal((await post('/payment-access/arm')).status, 200);
  await waitFor(async () => (await access()).ready === true, 150, 'ready tras reparar');
  assert.deepEqual(await ruleCounts(), n);
  ok('5. Reinstalación idempotente: reparado y ready:true sin duplicados');

  // 6) Si el router deja de confirmar (SYNC detenido), el estado caduca solo.
  await sync(false);
  await waitFor(async () => (await access()).ready === false, 260, 'caduca sin confirmaciones');
  await sync(true);
  await waitFor(async () => (await access()).ready === true, 150, 'vuelve a ready al reanudar');
  ok('6. Sin confirmaciones del router el estado caduca (ready:false) y vuelve al reanudar');

  // 7) Reversión específica por SYNC.
  assert.equal((await post('/payment-access/rollback')).status, 200);
  await waitFor(async () => (await access()).state === 'removed', 150, 'removed');
  assert.deepEqual(await ruleCounts(), { filter: 0, mangle: 0 }); assert.equal((await access()).ready, false);
  ok('7. Reversión por SYNC: sin reglas ROYOTA y ready:false (removed)');

  }
  // 8) Etapa 5 por el mismo canal: armar → el router aplica y confirma "ok" tras verificar; reversión → "undone".
  const e5 = async () => (await (await fetch(B + '/api/mikrotik/etapa5/status', { headers: H })).json());
  // Laboratorio: el router debe tener los perfiles de los planes que el servidor enviará (en producción ya existen los 8).
  const pl = await (await fetch(B + '/api/plans')).json().catch(() => ({}));
  const planes = Array.isArray(pl) ? pl : (pl.plans || pl.data || []);
  for (const p of planes) { const nm = String(p.profile_name && p.profile_name !== 'default' ? p.profile_name : p.name || ''); if (nm && !(await rest('GET', '/ip/hotspot/user/profile?name=' + encodeURIComponent(nm))).length) await rest('PUT', '/ip/hotspot/user/profile', { name: nm, 'shared-users': '1' }); }
  console.log('   perfiles de planes en el router:', planes.length);
  // 8a) Con el script de SYNC de permisos reducidos, RouterOS no deja editar el programador de medianoche: Etapa 5 debe
  // detenerse ANTES de cambiar nada ("failed", sin reversión guardada, reloj intacto) y no dejar restos.
  const ntp0 = (await rest('GET', '/system/ntp/client')).enabled;
  assert.equal((await post('/etapa5/arm')).status, 200);
  await waitFor(async () => (await e5()).state === 'failed', 150, 'etapa5 failed por permisos');
  assert.equal((await rest('GET', '/system/script?name=royota-etapa5-undo')).length, 0, 'no queda reversión ni restos');
  assert.equal((await rest('GET', '/system/ntp/client')).enabled, ntp0, 'el reloj NTP no se tocó');
  ok('8a. Con permisos de SYNC insuficientes, Etapa 5 se detiene antes de cambiar nada (failed, sin restos)');
  // 8b) Con la política completa del script de SYNC (como el original instalado), aplica y confirma.
  await rest('PATCH', '/system/script/' + (await rest('GET', '/system/script?name=sync-cloud-vouchers'))[0]['.id'], { policy: 'read,write,test,ftp,policy,sensitive,reboot,password,sniff,romon' });
  assert.equal((await post('/etapa5/arm')).status, 200);
  await waitFor(async () => (await e5()).state === 'ok', 150, 'etapa5 ok').catch(async (e) => { throw new Error(e.message.slice(0, 200) + ' E5=' + JSON.stringify(await e5())); });
  assert.equal((await rest('GET', '/system/script?name=royota-etapa5-undo')).length, 1);
  assert.equal((await post('/etapa5/undo')).status, 200);
  await waitFor(async () => (await e5()).state === 'undone', 150, 'etapa5 undone').catch(async (e) => { const lg = (await rest('GET', '/log')).filter((x) => /error|failure|no such/i.test(x.topics + x.message)).slice(-6).map((x) => x.time + ' ' + String(x.message).slice(0, 160)); throw new Error(e.message.slice(0, 60) + ' E5=' + JSON.stringify(await e5()) + ' LOG=' + lg.join(' || ')); });
  assert.equal((await rest('GET', '/system/script?name=royota-etapa5-undo')).length, 0);
  ok('8. Etapa 5 por SYNC: aplicada y confirmada por el router (ok); reversión confirmada (undone)');

  // 9) Canal B v2 por SYNC real: armar (con guarda TLS) → instalar DESHABILITADO y verificar → habilitar → estado para el asistente → retirar.
  const SEC = 'LabSecretoCanalB' + 'x'.repeat(30);
  const cbs = async () => (await (await fetch(B + '/api/mikrotik/canal-b/status', { headers: H })).json());
  const cbScripts = async () => (await rest('GET', '/system/script')).map((x) => x.name).filter((n) => /^royota-canal-b|^royota-pago-undo/.test(n));
  assert.equal((await post('/canal-b/arm', { secret: 'corto' })).status, 409, 'sin informe TLS ni aceptación explícita: rechazado');
  assert.equal((await post('/canal-b/arm', { secret: 'corto', acepto_riesgo_tls: true })).status, 400, 'secreto inválido rechazado');
  assert.equal((await post('/canal-b/arm', { secret: SEC, acepto_riesgo_tls: true, url: 'https://10.0.2.2:18600/recovery/cmd.rsc' })).status, 200);
  await waitFor(async () => (await cbs()).state === 'ok', 200, 'canal B ok').catch(async (e) => { throw new Error(e.message.slice(0, 200) + ' CB=' + JSON.stringify(await cbs())); });
  assert.equal((await cbScripts()).length, 10, 'scripts del Canal B instalados');
  assert.equal((await rest('GET', '/system/scheduler?name=royota-canal-b'))[0].disabled, 'true', 'instalado DESHABILITADO');
  assert.ok(!(await scrSource('royota-canal-b-respaldo-sync')).includes(TOKEN), 'el respaldo no contiene el token');
  assert.equal(await scrSource('royota-canal-b-token'), TOKEN);
  assert.equal((await cbs()).armed, false, 'el secreto en memoria se descarta tras el ACK');
  assert.equal((await post('/canal-b/enable')).status, 200);
  await waitFor(async () => (await cbs()).state === 'enabled', 150, 'canal B enabled');
  assert.equal((await rest('GET', '/system/scheduler?name=royota-canal-b'))[0].disabled, 'false');
  const est = await (await fetch(B + '/api/mikrotik/instalacion/estado', { headers: H })).json();
  assert.equal(est.interruptores.ENABLE_CANALB_INSTALL, true); assert.equal(est.canalB.state, 'enabled');
  assert.ok(!JSON.stringify(est).includes(SEC) && !JSON.stringify(await cbs()).includes(SEC), 'el secreto no aparece en ninguna respuesta de la API');
  assert.equal((await fetch(B + '/api/mikrotik/instalacion/estado')).status, 401, 'sin sesión no se ve el estado');
  assert.equal((await post('/canal-b/remove')).status, 200);
  await waitFor(async () => (await cbs()).state === 'removed', 150, 'canal B removed');
  assert.equal((await cbScripts()).length, 0);
  ok('9. Canal B por SYNC real: guarda TLS, instalado deshabilitado y verificado, secreto no persistido ni expuesto, habilitado, estado para el asistente, retirado');

  await sync(false); proc.kill(); proxy.close(); console.log('OK test-acceso-pago-sync-chr'); setTimeout(() => process.exit(0), 500);
})().catch((e) => { console.error('FALLO:', e.message); if (proc) proc.kill(); process.exit(1); });
