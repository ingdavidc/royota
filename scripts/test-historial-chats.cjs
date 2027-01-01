'use strict';
// Historial de conversaciones del bot: nada secreto se guarda, no se pierde ni se repite nada y el bot no depende de él (Emulator).
//   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-historial-chats.cjs"
const assert = require('node:assert/strict');
const crypto = require('node:crypto'), fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido');
for (const k of ['FIREBASE_SERVICE_ACCOUNT', 'GEMINI_API_KEY', 'WHATSAPP_TOKEN', 'MIKROTIK_PASS']) process.env[k] = ' ';
const JWT = 'hc-jwt-secret-min-32-characters-long!!';
Object.assign(process.env, { NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'demo-royota-lab', DB_PATH: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'royota-hc-')), 'f.db'), ADMIN_PASS: 'LabAdminPass!2026', JWT_SECRET: JWT, MIKROTIK_SYNC_TOKEN: 'token-router-sync-32-chars-minimum-A', WHATSAPP_ENABLED: 'false' });
const ok = (m) => console.log('OK', m), key = (s) => crypto.createHash('sha256').update(s).digest('hex');
const H = require('../src/services/chat-history'), { createSellerDesk, hashPin } = require('../src/services/whatsapp-seller'), vista = require('../docs/js/bot-chats.js');

(async () => {
  const { mask } = H, conocida = (c) => c === 'PUEDES' || c === '48213377';
  // 1. Lo secreto
  const nunca = [
    [{ pin: true }, 'mi clave rara', /clave/], [{}, '482917', /482917/], [{}, '48 29-17', /48|29|17/], [{}, '482917003355', /\d/], [{ seller: true }, 'ya puse 482917 y nada', /\d/], [{}, 'mi pin es 482917', /\d/], [{}, 'la clave: 48 29 17', /\d/],
    [{}, 'mi ficha es EAB3K9Q y no entra', /AB3K/i], [{}, 'eab3k9q', /ab3k/i], [{}, 'codigo ABCD-EFG2', /ABCD/], [{}, 'KMNPQR', /KMNP/], [{}, 'kmnpqrst', /kmnp/], [{ isCode: conocida }, 'puedes', /pued/i], [{ isCode: conocida }, 'es la 48213377', /4821/],
    [{ from: 'b' }, 'Entrega la ficha *EAB3K9Q*.', /AB3K/], [{ from: 'b' }, 'Ficha *HJKMNPQ* lista', /HJKM/], [{ from: 'b' }, 'Código actual del restaurante: *4700*', /4700/], [{ from: 'b' }, 'Dile este código al administrador: *5821*.', /5821/], [{ from: 'b' }, 'El código del restaurante ahora es *4701*.', /4701/],
  ];
  for (const [o, t, no] of nunca) assert.doesNotMatch(mask(t, o), no, t);
  for (const [o, t] of [[{}, 'hola, cuánto vale la de 5horas?'], [{}, 'buenas tardes'], [{}, 'gracias'], [{}, '1'], [{}, 'NO FUNCIONA EL INTERNET'], [{}, 'pagué 5000 por nequi'], [{ from: 'b' }, 'Plan 5 Horas Básico: $5.000. Llama al 3001234567'], [{ from: 'b' }, 'El radicado *PQRS-AB12CD34EF* está pendiente'], [{ from: 'b' }, '5. Código del restaurante\n6. Ficha de emergencia'], [{ from: 'b' }, 'Abre https://royota.dctelematica.com/']]) assert.equal(mask(t, o), t);
  assert.equal(H.describe({ imageMessage: { caption: 'mi pago' } }), '📷 Envió una foto: mi pago'); assert.equal(H.describe({ audioMessage: {} }), '🎤 Envió un audio'); assert.equal(H.describe({ conversation: 'hola' }), 'hola');
  ok('1. El PIN, los códigos de las fichas y el del restaurante no se guardan, y lo demás se lee completo');

  // 2. Vendedor real: se sabe cuándo el bot espera el PIN, aun si escribe cualquier cosa
  const TEL = '573000000001', desk = createSellerDesk({ phones: TEL, pinHash: hashPin('739154'), deps: { listAccess: async () => [] } });
  assert.deepEqual(desk.inspect({ phone: TEL }), { seller: true, pin: false }); assert.deepEqual(desk.inspect({ phone: '573009999999' }), { seller: false, pin: false });
  await desk.handle({ phone: TEL, text: 'vendedor' }); assert.equal(desk.inspect({ phone: TEL }).pin, true); await desk.handle({ phone: TEL, text: '739154' }); assert.equal(desk.inspect({ phone: TEL }).pin, false);
  ok('2. Reconoce al vendedor y el momento en que el bot le pide el PIN');

  // 3. Guardado: agrupado, sin lecturas, sin repetidos y a prueba de dos servidores a la vez
  const store = require('../src/services/firestore-store'), metrics = require('../src/services/firestore-metrics'), { getBogotaDateStr } = require('../src/utils/helpers');
  const mine = () => H.createHistory({ setTimer: () => 1 }), a = mine(), b = mine(), cli = key('cliente'), ven = key('vendedor'), t0 = Date.now(), hoy = getBogotaDateStr(new Date(t0));
  const antes = metrics.snapshot().total;
  a.record({ key: cli, who: '573001112233', name: 'Ana Pérez', from: 'c', text: 'hola <img src=x onerror=alert(1)>', now: t0 }); a.record({ key: cli, who: '573001112233', from: 'b', text: 'Hola, ¿en qué te ayudo?', now: t0 + 1000 });
  a.record({ key: ven, who: TEL, name: 'Caseta', from: 'c', text: '739154', pin: true, seller: true, now: t0 + 2000 }); b.record({ key: cli, who: '573001112233', from: 'c', text: 'hola otra vez', now: t0 + 3000 });
  await Promise.all([a.flush(), b.flush()]); const luego = metrics.snapshot().total;
  assert.equal(luego.reads - antes.reads, 0, 'guardar no gasta lecturas'); assert.equal(luego.writes - antes.writes, 3, 'una escritura por chat y por guardado');
  const c = await a.open(cli); assert.deepEqual(c.messages.map((m) => [m.from, m.text]), [['c', 'hola <img src=x onerror=alert(1)>'], ['b', 'Hola, ¿en qué te ayudo?'], ['c', 'hola otra vez']]); assert.equal(c.name, 'Ana Pérez'); assert.equal(c.kind, 'cliente');
  const v = await a.open(ven); assert.deepEqual([v.kind, v.messages[0].text], ['vendedor', H.PIN_HIDDEN]);
  a.record({ key: ven, who: TEL, from: 'c', text: 'hola', now: t0 + 4000 }); await a.flush(); assert.equal((await a.open(ven)).kind, 'vendedor', 'no pierde que es vendedor');
  assert.equal(JSON.stringify(await store.listCollection('whatsapp_chats')).includes('739154'), false); ok('3. Guarda todo una sola vez, sin lecturas y aunque haya dos servidores durante una publicación');

  // 4. La base falla
  let modo = 'caida', llamadas = []; const falso = H.createHistory({ setTimer: () => 1, deps: { day: () => hoy, paused: () => modo === 'pausa', isCode: () => false, getDoc: async () => { throw new Error('caida'); }, setDoc: async () => { throw new Error('caida'); }, append: async (p, f, i) => { if (modo === 'caida') throw new Error('sin red'); llamadas.push(i.length); return { ok: modo !== 'mala', status: modo === 'mala' ? 400 : 200 }; } } });
  falso.record({ key: cli, from: 'c', text: 'uno' }); await falso.flush(); falso.record({ key: cli, from: 'c', text: 'dos' }); modo = 'pausa'; await falso.flush(); assert.deepEqual(llamadas, []); modo = 'bien'; await falso.flush(); assert.deepEqual(llamadas, [2], 'al volver guarda lo pendiente');
  falso.record({ key: cli, from: 'c', text: 'x' }); modo = 'mala'; await falso.flush(); await falso.flush(); assert.deepEqual(llamadas, [2, 1], 'lo rechazado no se repite sin fin'); modo = 'pausa'; for (let i = 0; i < 2000; i++) falso.record({ key: key('k' + i), from: 'c', text: 't' + i }); modo = 'bien'; llamadas = []; await falso.flush(); assert.ok(llamadas.length <= 500, 'la memoria tiene tope');
  assert.equal(await falso.noticeFor(cli), H.NOTICE); falso.record({ key: 'mala', from: 'c', text: 'x' }); falso.record({}); ok('4. Si la base falla el bot sigue, lo pendiente se guarda al volver y la memoria tiene tope');

  // 5. Aviso una sola vez, también tras reiniciar
  assert.equal(await a.noticeFor(cli), H.NOTICE); a.markNoticed(cli); assert.equal(await a.noticeFor(cli), ''); await new Promise((r) => setTimeout(r, 400)); assert.equal(await mine().noticeFor(cli), '');
  process.env.ENABLE_CHAT_HISTORY = 'false'; const ap = mine(); ap.record({ key: key('z'), from: 'c', text: 'x' }); await ap.flush(); assert.equal(await ap.open(key('z')), null); assert.equal(await ap.noticeFor(key('z')), ''); delete process.env.ENABLE_CHAT_HISTORY; ok('5. El aviso sale una sola vez por cliente, y el historial se puede apagar');

  // 6. Panel: solo con sesión, por fechas
  const express = require('express'), jwt = require('jsonwebtoken'), app = express(); app.use(express.json()); app.use('/api/whatsapp', require('../src/routes/whatsapp')); const srv = http.createServer(app); await new Promise((r) => srv.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${srv.address().port}/api/whatsapp/chats`;
  for (const u of ['', '/' + cli]) assert.ok([401, 403].includes((await fetch(base + u)).status), 'exige sesión');
  const { getDb } = require('../src/database'), adm = getDb().prepare('SELECT id, username FROM admins LIMIT 1').get(), tok = jwt.sign({ id: adm?.id || 1, sub: adm?.id || 1, username: adm?.username || 'admin', role: 'admin' }, JWT, { expiresIn: '5m' }), ver = async (u) => { const r = await fetch(base + u, { headers: { Authorization: 'Bearer ' + tok } }); return [r.status, await r.json(), r.headers.get('cache-control')]; };
  const [st, lista, cc] = await ver(`?from=${hoy}&to=${hoy}`); assert.equal(st, 200, JSON.stringify(lista)); assert.equal(cc, 'no-store'); assert.deepEqual(lista.chats.map((x) => x.kind), ['vendedor', 'cliente']); assert.ok(['hola otra vez', 'Hola, ¿en qué te ayudo?'].includes(lista.chats[1].last_text), 'con dos servidores a la vez gana cualquiera de los dos');
  assert.equal((await ver('?from=2026-01-01&to=2026-01-02'))[1].chats.length, 0); assert.equal((await ver('?from=x&to=y'))[0], 400); assert.equal((await ver('/abc'))[0], 400); assert.equal((await ver('/' + key('nadie')))[0], 404); assert.equal((await ver('/' + cli))[1].messages.length, 3); srv.close();
  assert.equal(vista.filtrar(lista.chats, 'perez', '').length, 1); assert.equal(vista.filtrar(lista.chats, '300 111', 'cliente').length, 1); assert.equal(vista.filtrar(lista.chats, '', 'vendedor').length, 1); assert.equal(vista.numero('573001112233'), '300 111 2233'); ok('6. El panel lo muestra solo con tu sesión, con búsqueda, tipo y fechas');

  // 7. Se borra a los 30 días
  a.record({ key: cli, from: 'c', text: 'viejo', now: t0 - 31 * 86400000 }); a.record({ key: cli, from: 'c', text: 'limite', now: t0 - 30 * 86400000 }); await a.flush(); assert.equal((await a.open(cli)).messages.length, 5);
  assert.equal(await a.cleanup(), 1); assert.equal(await a.cleanup(), 0); assert.deepEqual((await a.open(cli)).messages.map((m) => m.text)[0], 'limite'); ok('7. Lo de más de 30 días se borra solo');

  // 8. El bot de verdad, con un WhatsApp simulado
  const EventEmitter = require('node:events'), enviados = [], ev = new EventEmitter(), id = require.resolve('@whiskeysockets/baileys'); let falla = false;
  require.cache[id] = { id, filename: id, loaded: true, exports: { default: () => ({ ev, user: { id: '573000000000@s.whatsapp.net', name: 'Bot' }, end() {}, sendMessage: async (jid, m) => { if (falla) throw new Error('sin red'); enviados.push([jid, m.text]); } }),
    useMultiFileAuthState: async () => ({ state: { creds: { me: { id: 'x' } } }, saveCreds: async () => {} }), fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1], isLatest: true }), DisconnectReason: { loggedOut: 401 }, normalizeMessageContent: (m) => m, Browsers: { ubuntu: () => [] } } };
  process.env.SELLER_WHATSAPP_PHONES = TEL; process.env.SELLER_PIN_HASH = hashPin('739154'); process.env.WHATSAPP_ENABLED = 'true'; require('../src/config').whatsapp.enabled = true;
  for (const f of ['whatsapp-bot', 'whatsapp-seller']) delete require.cache[require.resolve('../src/services/' + f)];
  const bot = require('../src/services/whatsapp-bot'); await bot.startWhatsAppBot(false); ev.emit('connection.update', { connection: 'open' });
  let n = 0; const escribe = async (tel, message, jid = tel + '@s.whatsapp.net') => { const antes = enviados.length; ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { id: 'M' + ++n, remoteJid: jid }, pushName: 'P' + tel.slice(-2), message }] }); for (let i = 0; i < 80 && enviados.length === antes; i++) await new Promise((r) => setTimeout(r, 50)); await new Promise((r) => setTimeout(r, 30)); return enviados[antes]?.[1] || ''; };
  const CL = '573005556677', r1 = await escribe(CL, { conversation: 'hola' }), r2 = await escribe(CL, { imageMessage: {} }); assert.ok(r1.endsWith(H.NOTICE), r1); assert.ok(r2 && !r2.includes('queda registrada'), r2);
  const p1 = await escribe(TEL, { conversation: 'vendedor' }); assert.match(p1, /PIN de gesti/); assert.ok(!p1.includes('queda registrada')); assert.match(await escribe(TEL, { conversation: '739154' }), /PIN correcto/);
  await bot.sendDirectWhatsAppMessage(CL, 'Tu caso fue resuelto'); await new Promise((r) => setTimeout(r, 50));
  falla = true; ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { id: 'F1', remoteJid: CL + '@s.whatsapp.net' }, message: { conversation: 'precio de los planes' } }] }); await new Promise((r) => setTimeout(r, 700)); falla = false;
  const hist = require('../src/services/chat-history'), { senderKey } = require('../src/services/whatsapp-abuse'), kc = await hist.open(senderKey('', CL)), kv = await hist.open(senderKey('', TEL));
  assert.deepEqual(kc.messages.map((m) => m.from).join(''), 'cbcbbc', 'lo que no se pudo enviar no aparece como enviado'); assert.equal(kc.messages[2].text, '📷 Envió una foto'); assert.equal(kc.messages[4].text, 'Tu caso fue resuelto'); assert.ok(!JSON.stringify(kc).includes('queda registrada'));
  assert.equal(kv.kind, 'vendedor'); assert.deepEqual(kv.messages.map((m) => m.from).join(''), 'cbcb'); assert.equal(kv.messages[2].text, H.PIN_HIDDEN); assert.equal(JSON.stringify(await store.listCollection('whatsapp_chats')).includes('739154'), false);
  ok('8. En el bot completo quedan cliente, vendedor y mensajes del panel, con el PIN oculto y el aviso una sola vez');
  console.log('PRUEBA COMPLETA: historial de conversaciones'); process.exit(0);
})().catch((e) => { console.error('FALLO', e); process.exit(1); });
