/**
 * Rotación del token entregada por Cloud SYNC (servidor real + CHR 7.25.1). SOLO LABORATORIO, tokens ficticios.
 * firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-rotacion-entrega-chr.cjs"
 */
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), https = require('node:https'), http = require('node:http');
const { spawn } = require('node:child_process');

assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido');
const ROOT = process.cwd(), OLD = 'chrlab-sync-token-32-chars-minimum', NEW = 'chrlab-NUEVO-token-0123456789-abcdefghij', PORT = 18787, B = `http://127.0.0.1:${PORT}`;
const TLS = path.join(os.homedir(), '.local', 'royota-lab-tests', 'tls');
const CHR = 'http://127.0.0.1:18080/rest', AUTH = 'Basic ' + Buffer.from('chr-test-admin:TestPass!2026').toString('base64');
const POL = 'ftp,reboot,read,write,policy,test,password,sniff,sensitive,romon';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function rest(method, p, body) {
  const r = await fetch(CHR + p, { signal: AbortSignal.timeout(120000), method, headers: { Authorization: AUTH, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const t = await r.text(); if (!r.ok) throw new Error(`${method} ${p} ${r.status} ${t.slice(0, 200)}`); return t ? JSON.parse(t) : null;
}
const ok = (m) => console.log('OK', m);
const src = async (n) => ((await rest('GET', '/system/script?name=' + n))[0] || {}).source || '';

// SYNC nuevo (TLS + cabecera): el mismo texto que genera la migración.
function tlsSource() {
  const code = fs.readFileSync(path.join(ROOT, 'src/services/mikrotik-sync-recovery.js'), 'utf8');
  const block = code.slice(code.indexOf('const newSourceRaw = ['), code.indexOf("].join('\\r\\n');") + "].join('\\r\\n');".length);
  return new Function('origin', 'token', 'probeQs', block + ' return newSourceRaw;')('https://10.0.2.2:18600', OLD, '');
}

let proc, log = '', H;
async function boot(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'royota-rot-'));
  const e = { ...process.env, NODE_ENV: 'production', PORT: String(PORT), DB_PATH: path.join(dir, 'f.db'), RENDER_EXTERNAL_URL: 'https://10.0.2.2:18600', MIKROTIK_CLOUD_SYNC_ONLY: 'true', MIKROTIK_MOCK: 'false',
    JWT_SECRET: 'chrlab-jwt-secret-min-32-characters-long', ADMIN_USER: 'admin', ADMIN_PASS: 'ChrLab!2026', FIREBASE_SERVICE_ACCOUNT: '', FIREBASE_PROJECT_ID: 'demo-royota-lab',
    WHATSAPP_ENABLED: 'false', ALERT_ENABLED: 'false', GEMINI_API_KEY: '', ENABLE_LIVE_WOMPI_PAYMENTS: 'false', ENABLE_CANALB_INSTALL: 'true', MIKROTIK_SYNC_TOKEN_NEXT: '', ...env };
  proc = spawn('node', ['src/server.js'], { cwd: ROOT, env: e });
  proc.stdout.on('data', (d) => { log += d; }); proc.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/api/payments/wompi/config')).ok) break; } catch { /* arrancando */ } await sleep(1000); }
  const l = await (await fetch(B + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'ChrLab!2026' }) })).json();
  H = { Authorization: 'Bearer ' + l.token };
}
const stop = async () => { proc.kill(); await sleep(2500); };
const get = async (p) => (await fetch(B + '/api/mikrotik/' + p, { headers: H })).json();
async function waitFor(f, secs, what) { const t = Date.now(); while (Date.now() - t < secs * 1000) { if (await f()) return Math.round((Date.now() - t) / 1000); await sleep(3000); } throw new Error('tiempo agotado: ' + what + ' | LOG ' + JSON.stringify((await rest('GET', '/log')).slice(-12).map((x) => x.message)) + ' | SRV ' + log.slice(-600)); }

(async () => {
  const T = (f) => fs.readFileSync(path.join(TLS, f), 'utf8');
  const proxy = https.createServer({ key: T('srv.key'), cert: T('srv.crt') + T('ca.crt') }, (q, s) => {
    const up = http.request({ host: '127.0.0.1', port: PORT, path: q.url, method: q.method, headers: q.headers }, (r) => { s.writeHead(r.statusCode, r.headers); r.pipe(s); });
    up.on('error', () => { s.writeHead(502); s.end(); }); q.pipe(up);
  });
  await new Promise((r) => proxy.listen(18600, '0.0.0.0', r));
  await rest('PUT', '/file', { name: 'royota-lab-ca.crt', contents: T('ca.crt') }).catch(() => {}); await sleep(1500);
  await rest('POST', '/certificate/import', { 'file-name': 'royota-lab-ca.crt', passphrase: '' }).catch(() => {});
  const [sched] = await rest('GET', '/system/scheduler?name=cloud-sync-scheduler'), [script] = await rest('GET', '/system/script?name=sync-cloud-vouchers');
  await rest('PATCH', '/system/script/' + script['.id'], { source: tlsSource(), policy: POL });
  await rest('PUT', '/system/script', { name: 'lab-reset-busy', source: ':global royotaSyncBusy; :set royotaSyncBusy false', policy: 'read,write,test' }).catch(() => {});
  await rest('POST', '/system/script/run', { number: 'lab-reset-busy' });
  await rest('PATCH', '/system/scheduler/' + sched['.id'], { disabled: 'false' });
  const before = await src('sync-cloud-vouchers');

  await boot({ MIKROTIK_SYNC_TOKEN: OLD });
  assert.equal((await fetch(B + '/api/mikrotik/canal-b/arm', { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ secret: 'a'.repeat(64), acepto_riesgo_tls: true }) })).status, 200);
  await waitFor(async () => ['ok', 'failed'].includes((await get('canal-b/status')).state), 200, 'Canal B');
  assert.equal((await get('canal-b/status')).state, 'ok');
  assert.equal((await fetch(B + '/api/mikrotik/sync/token/arm', { method: 'POST', headers: H })).status, 409);
  ok('1. Canal B instalado; sin token siguiente no se puede armar');
  await stop();

  await boot({ MIKROTIK_SYNC_TOKEN: OLD, MIKROTIK_SYNC_TOKEN_NEXT: NEW });
  await sleep(30000); assert.equal(await src('sync-cloud-vouchers'), before);
  ok('2. Con el token siguiente configurado pero sin armar, el router no cambia');
  assert.equal((await fetch(B + '/api/mikrotik/sync/token/arm', { method: 'POST', headers: H })).status, 200);
  const t = await waitFor(async () => (await get('sync/token/status')).state === 'ok', 150, 'rotación');
  const after = await src('sync-cloud-vouchers');
  assert.equal(after.replace(/\r/g, ''), before.replace(/\r/g, '').split(OLD).join(NEW));
  assert.equal(await src('royota-canal-b-token'), NEW);
  const bk = await src('royota-canal-b-respaldo-sync');
  assert.ok(bk.includes('@@TOKEN@@') && !bk.includes(OLD) && !bk.includes(NEW));
  for (const s of await rest('GET', '/system/script')) assert.ok(!String(s.source).includes(OLD), 'token viejo en ' + s.name);
  for (const s of await rest('GET', '/system/scheduler')) assert.ok(!String(s['on-event']).includes(OLD), 'token viejo en ' + s.name);
  ok('3. Rotado y confirmado en ' + t + ' s: SYNC y Canal B con el token nuevo; ningún script conserva el anterior');
  await stop();

  await boot({ MIKROTIK_SYNC_TOKEN: NEW });
  await waitFor(async () => (await fetch(B + '/api/mikrotik/test', { headers: H })).status === 200, 90, 'pulso con solo el token nuevo');
  ok('4. Con el token anterior revocado, el router sigue comunicando');
  await stop(); proxy.close(); process.exit(0);
})().catch((e) => { console.error('FALLO:', e.message); if (proc) proc.kill(); process.exit(1); });
