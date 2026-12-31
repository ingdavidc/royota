'use strict';
// Bloqueo durante el pago (src/services/mikrotik-payment-block.js): qué nombres corta, qué deja pasar y cuándo se envía al router.
//   node scripts/test-bloqueo-pago.cjs
const assert = require('node:assert/strict'), crypto = require('node:crypto');
delete process.env.ENABLE_PAYMENT_BLOCK; process.env.FIREBASE_SERVICE_ACCOUNT = ' ';
const b = require('../src/services/mikrotik-payment-block'), pa = require('../src/services/mikrotik-payment-access');
const ok = (m) => console.log('OK', m);

// Saludo TLS como el de Chrome: la llave poscuántica (1.216 bytes) puede ir antes del nombre y lo empuja al segundo paquete.
const u16 = (n) => Buffer.from([n >> 8, n & 255]), ext = (t, d) => Buffer.concat([u16(t), u16(d.length), d]);
const relleno = (semilla, n) => { let x = Buffer.alloc(0), h = Buffer.from(semilla); while (x.length < n) { h = crypto.createHash('sha256').update(h).digest(); x = Buffer.concat([x, h]); } return x.subarray(0, n); };
function saludo(host, alFinal = true) {
  const nombre = ext(0, Buffer.concat([u16(host.length + 3), Buffer.from([0]), u16(host.length), Buffer.from(host)])), llave = ext(0x33, relleno('llave ' + host, 1258)), otras = ext(0x17, Buffer.alloc(0));
  const e = Buffer.concat(alFinal ? [llave, nombre, otras] : [nombre, otras, llave]);
  const c = Buffer.concat([Buffer.from([3, 3]), relleno('azar ' + host, 32), Buffer.from([32]), relleno('sesion ' + host, 32), u16(32), relleno('cifrados', 32), Buffer.from([1, 0]), u16(e.length), e]);
  const h = Buffer.concat([Buffer.from([1, 0]), u16(c.length), c]);
  return Buffer.concat([Buffer.from([22, 3, 1]), u16(h.length), h]);
}
// RouterOS junta los primeros 2 KB de la conexión, sin los ceros y sin distinguir mayúsculas.
const RE = new RegExp(b.BLOCK_REGEXP, 'i'), corta = (host) => [true, false].every((f) => RE.test(saludo(host, f).subarray(0, 2048).toString('latin1').replace(/\0/g, ''))), toca = (host) => [true, false].some((f) => RE.test(saludo(host, f).subarray(0, 2048).toString('latin1').replace(/\0/g, '')));

const NO = `web.whatsapp.com mmg.whatsapp.net wa.me m.facebook.com graph.facebook.com scontent.xx.fbcdn.net fb.com fb.me m.me www.messenger.com i.instagram.com
  scontent.cdninstagram.com www.threads.com www.threads.net www.tiktok.com api16-normal.tiktokv.com v16-webapp.tiktokcdn-us.com x.com api.x.com twitter.com pbs.twimg.com t.co
  www.snapchat.com cf-st.sc-cdn.net web.telegram.org t.me discord.com gateway.discord.gg media.discordapp.net m.youtube.com youtubei.googleapis.com i.ytimg.com
  rr3---sn-hp57knds.googlevideo.com www.netflix.com occ-0-1.1.nflxso.net www.disneyplus.com open.spotify.com i.scdn.co www.twitch.tv kick.com www.reddit.com i.redd.it
  www.pinterest.com i.pinimg.com www.roblox.com betplay.com.co www.pornhub.com nordvpn.com engage.cloudflareclient.com
  lf16-tiktok-web.ttwstatic.com www.capcut.com www.lemon8-app.com www.linkedin.com static.licdn.com bsky.app www.paramountplus.com www.espn.com.co www.winsports.co music.apple.com
  store.steampowered.com www.minecraft.net www.temu.com img.kwcdn.com www.shein.com.co es.aliexpress.com www.mediafire.com mullvad.net www.torproject.org login.tailscale.com`.split(/\s+/);
const SI = [...pa.PAYMENT_ALLOWED_HOSTS.map((h) => h.replace('*.', 'www.')), ...`checkout.wompi.co production.wompi.co api.wompi.co cdn.wompi.co wompijs.wompi.com public-assets.wompi.com
  b2b-experiences.nequi.com.co api.nequi.com oauth.nequi.com sucursalpersonas.transaccionesbancolombia.com registro.pse.com.co device.clearsale.com.br sonicsdk.mastercard.com src.mastercard.com
  centinelapi.cardinalcommerce.com firebaseinstallations.googleapis.com fcm.googleapis.com firebase-settings.crashlytics.com app-measurement.com play.googleapis.com
  cognito-idp.us-east-1.amazonaws.com d1a2b3c4.cloudfront.net www.gstatic.com www.recaptcha.net www.google.com captive.apple.com www.fedex.com cdn-x.com amex.com chat.me.co`.split(/\s+/)];

for (const h of NO) assert.ok(corta(h), 'debe cortar ' + h);
ok(`1. Corta ${NO.length} direcciones de mensajes, redes sociales, video, juegos y VPN, aunque el nombre llegue en el segundo paquete`);
for (const h of SI) assert.ok(!toca(h), 'no debe tocar ' + h);
ok(`2. No toca ${SI.length} direcciones para pagar: portal, Wompi, Nequi, bancos, tarjetas y los servicios que usan sus aplicaciones`);

const poner = b.blockInstallLines(true).join('\n'), quitar = b.blockInstallLines(false).join('\n');
assert.equal((poner.match(/filter add chain="royota-checkout-filter"/g) || []).length, 5);
assert.doesNotMatch(quitar, / add /);
for (const l of (poner + '\n' + quitar).split('\n').filter((x) => / remove /.test(x))) assert.match(l, /remove \[find where (comment~"\^ROYOTA pago bloqueo "|name="royota-pago-bloqueo"|list="royota-pago-bloqueo")\]/, 'solo borra lo suyo: ' + l);
assert.match(poner, new RegExp(`comment="ROYOTA pago bloqueo ${b.BLOCK_VERSION}"`));
assert.doesNotMatch(b.BLOCK_REGEXP, /["\\$?]/, 'sin caracteres que RouterOS interprete dentro de comillas');
assert.ok(pa.buildBlockInstall('https://royota-bot.onrender.com/api/mikrotik/sync/ack', 'token-de-prueba-123').length < 16_000);
assert.match(pa.buildPaymentAccessProbe('https://x.co/ack', ''), /-bloqueo/); assert.doesNotMatch(pa.buildPaymentAccessProbe('https://x.co/ack', ''), / (add|remove|set) .*royota-pago-bloqueo/, 'la verificación solo lee');
pa.acknowledgePaymentAccess('ready', 'ligero-bloqueo'); assert.equal(pa.paymentAccessStatus().detail, 'ligero-bloqueo');
ok('3. El instalador agrega 5 reglas, solo borra lo suyo y el router informa «ligero-bloqueo»');

let t = 1e12; const cx = { uptimeSec: 9999, calm: true }, nuevo = () => b.createPaymentBlock({ now: () => t }), min = (n) => { t += n * 60_000; };
{
  const c = nuevo(); assert.equal(c.due(cx), false); c.onAck('ready', 'ligero'); c.onAck('ready', 'ligero'); assert.equal(c.due(cx), false, 'dos avisos en el mismo minuto cuentan como uno');
  min(1); c.onAck('ready', 'ligero'); assert.equal(c.due({ ...cx, calm: false }), false); assert.equal(c.due({ ...cx, uptimeSec: 60 }), false); assert.equal(c.due(cx), true); assert.equal(c.due(cx), false, 'no lo repite');
  min(4); assert.equal(c.due(cx), false); min(1.1); assert.equal(c.due(cx), true, 'reintenta a los 5 minutos'); min(5.1); assert.equal(c.due(cx), false); min(5); assert.equal(c.due(cx), true, 'luego a los 10');
  min(1); c.onAck('ready', 'ligero-bloqueo'); min(500); assert.equal(c.due(cx), false, 'confirmado: nada más que enviar');
  for (let i = 0; i < 2; i++) { min(1); c.onAck('ready', 'ligero'); } assert.equal(c.due(cx), true, 'si un apagón lo borra, vuelve a enviarlo');
}
{ const c = nuevo(); for (const [e, d] of [['configuration', 'reglas60'], ['configuration', 'complemento0'], ['ready', 'v2'], ['', '']]) for (let i = 0; i < 4; i++) { min(1); c.onAck(e, d); } assert.equal(c.due(cx), false); }
ok('4. Lo envía tras dos verificaciones seguidas, con el router en calma; reintenta espaciado y lo repone tras un apagón');

process.env.ENABLE_PAYMENT_BLOCK = 'false';
{ const c = nuevo(); for (let i = 0; i < 3; i++) { min(1); c.onAck('ready', 'ligero'); } assert.equal(c.due(cx), false, 'apagado y sin poner: nada que hacer'); for (let i = 0; i < 2; i++) { min(1); c.onAck('ready', 'ligero-bloqueo'); } assert.equal(c.due(cx), true); assert.doesNotMatch(b.blockInstallLines().join('\n'), / add /); }
ok('5. ENABLE_PAYMENT_BLOCK=false lo retira del router');
console.log('OK test-bloqueo-pago'); process.exit(0);
