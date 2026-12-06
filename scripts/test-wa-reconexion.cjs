/**
 * Reconexión y protección de la sesión de WhatsApp. Solo Firebase Emulator, con Baileys simulado.
 *   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-wa-reconexion.cjs"
 */
'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), zlib = require('node:zlib'), Module = require('node:module');
assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'requiere Emulator');
const ROOT = path.join(__dirname, '..'), TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ryt-wa-'));
fs.cpSync(path.join(ROOT, 'src'), path.join(TMP, 'src'), { recursive: true }); // la sesión de prueba nunca toca data/ del proyecto
Object.assign(process.env, { NODE_ENV: 'test', FIREBASE_PROJECT_ID: 'demo-royota-lab', FIREBASE_SERVICE_ACCOUNT: ' ', GEMINI_API_KEY: '', WHATSAPP_ENABLED: 'true', DB_PATH: path.join(TMP, 'f.db'), NODE_PATH: path.join(ROOT, 'node_modules') });
Module._initPaths();
const realTimeout = global.setTimeout;
global.setTimeout = (fn, ms, ...a) => realTimeout(fn, ms >= 1000 ? ms / 1000 : ms, ...a); // 1 s = 1 ms
const sleep = (ms) => new Promise((r) => realTimeout(r, ms));

let sockets = 0, behaviour = 'close405', live = { version: [2, 3000, 1099999999], isLatest: true }; const used = [];
const fake = {
  default: (opts) => {
    sockets++; used.push(opts.version.join('.'));
    const handlers = {};
    const sock = { ev: { on: (n, f) => { handlers[n] = f; }, removeAllListeners: (n) => { delete handlers[n]; } }, end() {}, logout: async () => {}, user: { id: '570000000000:1@s.whatsapp.net' } };
    realTimeout(() => {
      const h = handlers['connection.update']; if (!h) return;
      if (behaviour === 'open') h({ connection: 'open' });
      else h({ connection: 'close', lastDisconnect: { error: { output: { statusCode: behaviour === 'close401' ? 401 : 405 } } } });
    }, 5);
    return sock;
  },
  useMultiFileAuthState: async (dir) => ({ state: { creds: JSON.parse(fs.existsSync(path.join(dir, 'creds.json')) ? fs.readFileSync(path.join(dir, 'creds.json'), 'utf8') : '{}') }, saveCreds: async () => {} }),
  DisconnectReason: { loggedOut: 401, restartRequired: 515 }, fetchLatestWaWebVersion: async () => live, normalizeMessageContent: (m) => m, Browsers: { ubuntu: () => [] },
};
const load = Module._load;
Module._load = function (id, ...rest) { return id === '@whiskeysockets/baileys' ? fake : load.call(this, id, ...rest); };

const s = (f) => require(path.join(TMP, 'src', f));
const fc = s('services/firestore-client'), auth = s('services/firestore-baileys-auth'), conn = s('services/whatsapp-connection');
const AUTH = path.join(TMP, 'data', 'baileys_auth');
const doc = async (p) => { const r = await fc.firestoreFetch(p); return r.ok ? (await r.json()).fields : null; };
const bundle = async () => JSON.stringify([await doc('/baileys_auth_bundle/meta'), await doc('/baileys_auth_bundle/chunk_0')]);
const put = (p, o) => fc.firestoreFetch(p, { method: 'PATCH', body: JSON.stringify({ fields: fc.toFirestoreFields(o) }) });
async function seed(files, chunk) {
  const data = chunk ?? zlib.gzipSync(JSON.stringify({ v: 1, files })).toString('base64');
  await put('/baileys_auth_bundle/chunk_0', { idx: 0, data }); await put('/baileys_auth_bundle/meta', { chunk_count: 1, total_files: Object.keys(files).length });
}
const session = { 'creds.json': JSON.stringify({ me: { id: '570000000000:1@s.whatsapp.net' }, registered: false }) };
for (let i = 0; i < 40; i++) session[`pre-key-${i}.json`] = JSON.stringify({ i });
const quiet = async () => { let last = -1; while (last !== sockets) { last = sockets; await sleep(2500); } };

(async () => {
  // Versión del protocolo
  assert.deepEqual((await conn.resolveWaVersion(async () => live)).version, live.version);
  for (const f of [async () => ({ version: [2, 3000, 1], isLatest: false }), async () => { throw new Error('red'); }]) assert.deepEqual((await conn.resolveWaVersion(f)).version, conn.FALLBACK_WA_VERSION);
  console.log('OK versión vigente; respaldo verificado si la consulta falla');

  await seed(session); await put('/baileys_auth/creds.json', { content: '{"me":{"id":"antigua"}}' });
  const original = await bundle();
  const bot = s('services/whatsapp-bot');

  // Arranques simultáneos y consultas del panel durante la restauración
  const a = bot.startWhatsAppBot(); bot.getBotStatus(); const b = bot.startWhatsAppBot(); bot.getBotStatus(); await Promise.all([a, b]);
  assert.equal(sockets, 1); assert.equal(fs.readdirSync(AUTH).length, 41);
  console.log('OK un solo arranque; sesión restaurada completa antes del socket');

  // 405 repetido: reintentos progresivos y parada
  await quiet(); for (let i = 0; i < 5; i++) { bot.getBotStatus(); await sleep(50); } await quiet();
  assert.equal(sockets, 1 + conn.RETRY_DELAYS_MS.length); assert.equal(bot.getBotStatus().status, 'disconnected');
  assert.equal(await bundle(), original); assert.equal(used.at(-1), live.version.join('.'));
  console.log(`OK 405: ${sockets} intentos, detenido; panel no lo reactiva; sesión guardada idéntica`);

  // "Reiniciar" del panel habilita nuevos intentos
  let before = sockets; behaviour = 'open'; await bot.restartBot(); await sleep(500);
  assert.equal(sockets, before + 1); assert.equal(bot.getBotStatus().status, 'connected');
  console.log('OK reinicio manual conecta de nuevo');

  // 401: se detiene sin borrar la sesión
  behaviour = 'close401'; before = sockets; await bot.restartBot(); await quiet();
  assert.equal(sockets, before + 1); assert.ok(await doc('/baileys_auth_bundle/meta')); assert.ok(fs.existsSync(path.join(AUTH, 'creds.json')));
  assert.equal(JSON.parse(zlib.gunzipSync(Buffer.from((await doc('/baileys_auth_bundle/chunk_0')).data.stringValue, 'base64'))).files['creds.json'], session['creds.json']);
  console.log('OK 401: detenido y sesión conservada');

  // Credenciales vacías no sobrescriben una sesión válida
  const saved = await bundle(), empty = path.join(TMP, 'vacia'); fs.mkdirSync(empty); fs.writeFileSync(path.join(empty, 'creds.json'), '{}');
  assert.equal(await auth.syncAllAuthFilesToFirestore(empty), 0); assert.equal(await bundle(), saved);
  console.log('OK credenciales sin vincular no sobrescriben la copia guardada');

  // Restauración fallida: no abre socket, no usa la copia antigua, no escribe
  await bot.shutdownWhatsAppBot(); fs.rmSync(AUTH, { recursive: true, force: true });
  await seed(session, 'no-es-gzip'); const broken = await bundle(); before = sockets; behaviour = 'close405';
  await bot.restartBot(); await sleep(1500);
  assert.equal(sockets, before); assert.ok(!fs.existsSync(path.join(AUTH, 'creds.json'))); assert.equal(await bundle(), broken);
  console.log('OK restauración fallida: sin socket, sin copia antigua, sin escrituras');
  await bot.shutdownWhatsAppBot();
  console.log('OK test-wa-reconexion'); process.exit(0);
})().catch((e) => { console.error('FALLO', e.stack || e.message); process.exit(1); });
