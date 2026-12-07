'use strict';
/**
 * Migración TLS entregada por Cloud SYNC real (servidor + CHR 7.25.1). SOLO LABORATORIO. Cubre: comprobación previa que no cambia nada,
 * migración confirmada sin tocar permisos, y restauración automática por el vigilante cuando no llega la confirmación.
 * firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-tls-migration-chr.cjs"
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
let extraEnv = {};
async function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'royota-pa-'));
  const e = { ...process.env, NODE_ENV: 'production', PORT: String(PORT), DB_PATH: path.join(dir, 'f.db'), RENDER_EXTERNAL_URL: 'https://10.0.2.2:18600', MIKROTIK_CLOUD_SYNC_ONLY: 'true', MIKROTIK_MOCK: 'false',
    JWT_SECRET: 'chrlab-jwt-secret-min-32-characters-long', ADMIN_USER: 'admin', ADMIN_PASS: 'ChrLab!2026', MIKROTIK_SYNC_TOKEN: TOKEN, FIREBASE_SERVICE_ACCOUNT: '', FIREBASE_PROJECT_ID: 'demo-royota-lab',
    WHATSAPP_ENABLED: 'false', ALERT_ENABLED: 'false', GEMINI_API_KEY: '', ENABLE_LIVE_WOMPI_PAYMENTS: 'false', ENABLE_TLS_MIGRATION: 'true', ENABLE_CANALB_INSTALL: 'true', ...extraEnv, ENABLE_PAYMENT_ACCESS_INSTALL: 'true', ENABLE_PAYMENT_ACCESS_PROBE: 'true', ENABLE_ETAPA5_INSTALL: 'true', ENABLE_CANALB_INSTALL: 'true' };
  proc = spawn('node', ['src/server.js'], { cwd: ROOT, env: e });
  proc.stdout.on('data', (d) => { log += d; }); proc.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/api/payments/wompi/config')).ok) return; } catch { /* arrancando */ } await sleep(1000); }
  throw new Error('el servidor no arrancó ' + log.slice(-1200));
}

async function waitFor(f, secs, what) { const t = Date.now(); while (Date.now() - t < secs * 1000) { if (await f()) return Math.round((Date.now() - t) / 1000); await sleep(3000); } throw new Error('tiempo agotado: ' + what + ' | LOG ' + JSON.stringify((await rest('GET', '/log')).slice(-12).map((x) => x.message)) + ' | SRV ' + log.slice(-600)); }
(async () => {
  const T = (f) => fs.readFileSync(path.join(TLS, f), 'utf8');
  let bloquearNuevo = false;
  const proxy = https.createServer({ key: T('srv.key'), cert: T('srv.crt') + T('ca.crt') }, (q, s) => {
    if (bloquearNuevo && /[?&]mig=/.test(q.url) && q.url.includes('vouchers.rsc')) { s.writeHead(502); return s.end(); }
    const up = http.request({ host: '127.0.0.1', port: PORT, path: q.url, method: q.method, headers: q.headers }, (r) => { s.writeHead(r.statusCode, r.headers); r.pipe(s); });
    up.on('error', () => { s.writeHead(502); s.end(); }); q.pipe(up);
  });
  await new Promise((r) => proxy.listen(18600, '0.0.0.0', r));
  await rest('PUT', '/file', { name: 'royota-lab-ca.crt', contents: T('ca.crt') }).catch(() => {}); await sleep(1500);
  await rest('POST', '/certificate/import', { 'file-name': 'royota-lab-ca.crt', passphrase: '' }).catch(() => {});
  // SYNC "antiguo" como el de producción: sin validar certificado y con el token en la URL.
  const legacy = syncScriptSource().replace('mem=$mem"', 'mem=$mem&token=' + TOKEN + '"').replace(/ http-header-field="X-Sync-Token:[^"]*"/, '').replace('check-certificate=yes', 'check-certificate=no');
  assert.ok(legacy.includes('check-certificate=no') && legacy.includes('&token='));
  const [sched] = await rest('GET', '/system/scheduler?name=cloud-sync-scheduler'), [script] = await rest('GET', '/system/script?name=sync-cloud-vouchers');
  const POL = process.env.SYNC_POLICY || 'read,write,test';
  const sc = async () => (await rest('GET', '/system/script?name=sync-cloud-vouchers'))[0];
  const wd = async () => (await rest('GET', '/system/scheduler?name=royota-sync-watchdog')).length;
  const usarLegacy = () => rest('PATCH', '/system/script/' + script['.id'], { source: legacy, policy: POL });
  await usarLegacy();
  await rest('PUT', '/system/script', { name: 'lab-reset-busy', source: ':global royotaSyncBusy; :set royotaSyncBusy false', policy: 'read,write,test' }).catch(() => {});
  await rest('POST', '/system/script/run', { number: 'lab-reset-busy' });
  await rest('PATCH', '/system/scheduler/' + sched['.id'], { disabled: 'false' });
  const before = await sc(); const schedBefore = (await rest('GET', '/system/scheduler?name=cloud-sync-scheduler'))[0];
  let H;
  const start = async () => { await boot(); const l = await (await fetch(B + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'ChrLab!2026' }) })).json(); H = { Authorization: 'Bearer ' + l.token }; };
  const arm = async () => assert.equal((await fetch(B + '/api/mikrotik/sync/tls/arm', { method: 'POST', headers: H })).status, 200);
  let ult; const st = async () => { const v = (await (await fetch(B + '/api/mikrotik/sync/tls/status', { headers: H })).json()).state; if (v !== ult) { ult = v; console.log('OK estado', v, JSON.stringify((await rest('GET', '/log')).map((x) => x.message).filter((m) => /^ROYOTA/.test(m)).slice(-3))); } return v; };
  const stop = async () => { proc.kill(); await sleep(2500); };

  await start(); await arm();
  await waitFor(async () => (await st()) === 'failed', 120, 'comprobación previa NTP');
  assert.equal((await sc()).source, before.source); assert.equal(await wd(), 0);
  ok('1. Sin NTP sincronizado: se aborta (failed), SYNC intacto y sin vigilante');
  await stop();

  extraEnv = { TLS_MIGRATION_SKIP_NTP: 'laboratorio' }; await start(); bloquearNuevo = true; await arm();
  await waitFor(async () => { await st(); return (await wd()) === 1; }, 120, 'vigilante armado');
  const t3 = await waitFor(async () => (await wd()) === 0, 330, 'restauración por el vigilante');
  assert.equal((await sc()).source, before.source); assert.notEqual(await st(), 'ok');
  ok('2. Sin confirmación del código nuevo: el vigilante restaura el SYNC anterior exacto (' + t3 + ' s)');
  bloquearNuevo = false; await stop();

  await start();
  const cbSecret = 'a'.repeat(64);
  const cbPost = async (p, body) => assert.equal((await fetch(B + '/api/mikrotik/canal-b/' + p, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })).status, 200);
  const cbState = async () => (await (await fetch(B + '/api/mikrotik/canal-b/status', { headers: H })).json()).state;
  const src = async (n) => ((await rest('GET', '/system/script?name=' + n))[0] || {}).source || '';
  await cbPost('arm', { secret: cbSecret, acepto_riesgo_tls: true });
  await waitFor(async () => ['ok', 'failed'].includes(await cbState()), 200, 'instalación Canal B');
  assert.equal(await cbState(), 'ok'); const bk0 = await src('royota-canal-b-respaldo-sync');
  assert.ok(bk0.includes('@@TOKEN@@') && !bk0.includes(TOKEN) && bk0.includes('check-certificate=no'));
  ok('2b. Canal B instalado sobre el SYNC antiguo (token en URL): respaldo sin token');
  await arm();
  const t4 = await waitFor(async () => (await st()) === 'ok', 150, 'migración confirmada');
  const after = await sc();
  assert.ok(after.source.includes('check-certificate=yes') && after.source.includes('X-Sync-Token:') && !after.source.includes('&token='));
  assert.equal(after.policy, before.policy); assert.equal(await wd(), 0);
  const s2 = (await rest('GET', '/system/scheduler?name=cloud-sync-scheduler'))[0];
  assert.equal(s2['on-event'], schedBefore['on-event']); assert.equal(s2.policy, schedBefore.policy);
  await sleep(45000); assert.equal((await sc()).source, after.source);
  const n0 = (await rest('GET', '/system/script?name=sync-cloud-vouchers'))[0]['run-count']; await sleep(25000);
  assert.ok(Number((await sc())['run-count']) > Number(n0), 'el SYNC sigue ejecutándose');
  ok('3. Migración confirmada en ' + t4 + ' s: TLS validado, token en cabecera, permisos y programador intactos, sin vigilante');
  const bk1 = await src('royota-canal-b-respaldo-sync');
  assert.ok(bk1.includes('check-certificate=yes') && bk1.includes('@@TOKEN@@') && !bk1.includes(TOKEN), 'respaldo del Canal B actualizado: ' + bk1.slice(0, 120));
  ok('4. El respaldo del Canal B quedó actualizado con el SYNC TLS, sin token');
  await cbPost('arm', { secret: 'b'.repeat(64), acepto_riesgo_tls: true });
  await waitFor(async () => ['ok', 'failed'].includes(await cbState()), 200, 'reemplazo de secreto');
  assert.equal(await cbState(), 'ok'); assert.equal(await src('royota-canal-b-secreto'), 'b'.repeat(64));
  ok('5. Secreto del Canal B reemplazado por el SYNC ya con TLS');
  await stop(); proxy.close(); process.exit(0);
})().catch((e) => { console.error('FALLO:', e.message); if (proc) proc.kill(); process.exit(1); });
