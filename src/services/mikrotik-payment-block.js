'use strict';
/**
 * Bloqueo durante el pago: quien usa el acceso temporal para pagar en línea no puede abrir WhatsApp, redes sociales, video, juegos ni VPN.
 *
 * Por qué hace falta además de las 78 reglas "drop v1": esas reglas buscan el nombre del sitio con `tls-host`, que solo mira el primer
 * paquete. Chrome reparte su saludo TLS en dos paquetes (llave poscuántica) y el nombre pasa sin verse: medido el 25-dic-2026 en RouterOS
 * 7.25.1 con Chrome real, abrían WhatsApp Web, Facebook, Instagram, TikTok, X, YouTube y Netflix. WhatsApp, además, se conecta por el puerto
 * 5222 o por el 443 sin TLS, que ninguna regla miraba.
 *
 * Cinco reglas al final de la misma cadena, así que solo alcanzan a quien está pagando; una ficha activa no pasa por ellas:
 *  1) UDP: solo DNS, hora e IPsec (llamadas y mensajes de texto del operador por WiFi). Sin llamadas de WhatsApp, juegos, QUIC ni WireGuard.
 *  2) TCP: solo los puertos de páginas web.
 *  3) Las redes públicas de Meta (WhatsApp, Facebook, Instagram, Threads), por dirección: no depende del nombre ni del puerto.
 *  4) Los nombres de BLOCKED_NAMES. `layer7-protocol` junta el inicio de la conexión (2 KB) y sí ve el saludo partido.
 *  5) Ninguna conexión pasa de 5 MB: corta video, descargas y VPN que no estén en la lista. Cada página de pago usa menos de 1 MB por conexión.
 *
 * Es una lista de lo prohibido, no de lo permitido: Nequi y los bancos usan direcciones que no se pueden comprobar sin sus aplicaciones, y
 * cerrar todo lo demás podría impedir el pago. Otras páginas comunes siguen abriendo hasta que vence el acceso.
 *
 * Lo envía el SYNC cuando el router confirma el filtro ligero sin el bloqueo ("ligero" en vez de "ligero-bloqueo"). Es idempotente. No exige
 * espacio en el disco: si el router no puede guardar, queda en memoria, y tras un apagón el servidor lo vuelve a enviar. Sin el bloqueo la
 * compra sigue funcionando. ENABLE_PAYMENT_BLOCK=false lo retira del router.
 */
const crypto = require('crypto');

const F = '/ip firewall filter';
const L = '/ip firewall layer7-protocol';
const A = '/ip firewall address-list';
const BLOCK_CHAIN = 'royota-checkout-filter';
const BLOCK_NAME = 'royota-pago-bloqueo';
const BLOCK_PREFIX = 'ROYOTA pago bloqueo';
const BLOCK_SUFFIX = '-bloqueo';

// Redes IPv4 que anuncia Meta, AS32934 (stat.ripe.net, 25-dic-2026), agrupadas.
const META_NETWORKS = [
  '31.13.24.0/21', '31.13.64.0/18', '45.64.40.0/22', '57.141.0.0/19', '57.144.0.0/14', '66.220.144.0/20', '69.63.176.0/20',
  '69.171.224.0/19', '74.119.76.0/22', '102.132.96.0/20', '103.4.96.0/22', '129.134.0.0/16', '157.240.0.0/16', '163.70.128.0/17',
  '163.77.128.0/18', '173.252.64.0/18', '179.60.192.0/22', '185.60.216.0/22', '185.89.216.0/22', '204.15.20.0/22',
];

// Basta un pedazo del nombre: "tiktok" cubre tiktok.com, tiktokv.com y tiktokcdn.com. Un punto se escribe [.] porque es una expresión regular.
const BLOCKED_NAMES = [
  // Mensajes y llamadas
  'whatsapp', 'messenger', 'telegram', 'discord', 'signal[.]org', 'whispersystems', 'viber', 'wechat', 'imo[.]im', 'skype', 'zoom[.]us',
  // Redes sociales y citas
  'facebook', 'fbcdn', 'fbsbx', 'instagram', 'threads[.]', 'tiktok', 'ttwstatic', 'byteoversea', 'ibytedtos', 'ibyteimg', 'twitter', 'twimg',
  'musical[.]ly', 'muscdn', 'capcut', 'lemon8', 'ttlivecdn', 'ksapisrv', 'bigolive', 'bigo[.]tv', 'linkedin', 'licdn', 'bsky[.]', 'bereal', '9gag', 'quora',
  'bumble', 'happn', 'omegle', 'azarlive', 'snapchat', 'sc-cdn', 'pinterest', 'pinimg', 'reddit', 'redd[.]it', 'tumblr', 'kwai', 'likee', 'onlyfans', 'tinder', 'badoo', 'grindr',
  // Video y música
  'youtube', 'googlevideo', 'ytimg', 'netflix', 'nflx', 'disney', 'bamgrid', 'primevideo', 'aiv-cdn', 'hbomax', 'vix[.]com', 'crunchyroll',
  'dailymotion', 'vimeo', 'pluto[.]tv', 'twitch', 'ttvnw', 'kick[.]com', 'spotify', 'scdn[.]co', 'deezer', 'soundcloud', 'paramount', 'plex[.]tv', 'tubitv', 'stremio', 'magistv',
  'iptv', 'rumble[.]', 'bilibili', 'trovo[.]', 'dazn', 'winsports', 'espncdn', 'espn[.]', 'caracoltv', 'canalrcn', 'clarovideo', 'audiomack', 'music[.]apple',
  // Juegos, apuestas y adultos
  'roblox', 'rbxcdn', 'garena', 'supercell', 'epicgames', 'riotgames', 'callofduty', 'activision', 'blizzard', 'minecraft', 'mojang',
  'steampowered', 'steamcommunity', 'steamstatic', 'playstation', 'xboxlive', 'pubgmobile', 'hoyoverse', 'moonton', 'candycrush', 'miniclip', 'betplay', 'wplay', 'rushbet', 'betano', '1xbet', 'codere', 'bwin[.]', 'luckia',
  'yajuego', 'sportium', 'megapari', 'melbet',
  'pornhub', 'phncdn', 'xvideos', 'xnxx', 'xhamster', 'xhcdn', 'redtube', 'youporn', 'chaturbate', 'stripchat', 'cam4[.]', 'fansly',
  // Compras y descargas
  'temu[.]com', 'kwcdn', 'shein[.]com', 'aliexpress', 'mediafire', 'mega[.]nz', 'torrent', 'uptodown', 'apkpure',
  // VPN
  'nordvpn', 'expressvpn', 'surfshark', 'protonvpn', 'psiphon', 'turbovpn', 'windscribe', 'hotspotshield', 'tunnelbear', 'cloudflareclient',
  'mullvad', 'ipvanish', 'cyberghost', 'openvpn', 'privateinternetaccess', 'purevpn', 'hidemyass', 'hola[.]org', 'torproject', 'ultrasurf', 'supervpn', 'vpngate',
  'tailscale', 'zerotier',
];
// Nombres tan cortos que hay que exigirlos completos: x.com no debe bloquear a fedex.com.
const SHORT_NAMES = '[^a-z0-9-](x[.]com|fb[.](com|me|gg)|(wa|t|m)[.]me|t[.]co)[^a-z.]';
const BLOCK_REGEXP = `(${BLOCKED_NAMES.join('|')}|${SHORT_NAMES})`;

const RESET = 'action=reject reject-with=tcp-reset protocol=tcp';
const BLOCK_RULES = [
  'action=reject reject-with=icmp-port-unreachable protocol=udp dst-port=!53,123,500,4500',
  `${RESET} dst-port=!80,443,8443`,
  `${RESET} dst-address-list="${BLOCK_NAME}"`,
  `${RESET} layer7-protocol="${BLOCK_NAME}"`,
  `${RESET} connection-bytes=5000000-0`,
];
// Cambia cuando cambia cualquier parte: el router reemplaza la versión anterior.
const BLOCK_VERSION = crypto.createHash('sha256').update(JSON.stringify([META_NETWORKS, BLOCK_REGEXP, BLOCK_RULES])).digest('hex').slice(0, 8);

const MIN_MISSING = 2; // verificaciones seguidas (hay una por minuto)
const COUNT_GAP_MS = 45_000;
const MIN_UPTIME_SEC = 120;
const RETRY_MS = 5 * 60_000;
const MAX_RETRY_MS = 60 * 60_000;

const blockEnabled = () => String(process.env.ENABLE_PAYMENT_BLOCK || 'true').toLowerCase() !== 'false';

/** Solo lectura: agrega "-bloqueo" a royPf si está completo y al día. Va después de confirmar el filtro ligero. */
function blockChecks() {
  return [
    `:do { :if (([:len [${L} find where name="${BLOCK_NAME}" and comment="${BLOCK_PREFIX} ${BLOCK_VERSION}"]] = 1) && ` +
      `([:len [${F} find where chain="${BLOCK_CHAIN}" and comment~"^${BLOCK_PREFIX} [1-${BLOCK_RULES.length}]\\$" and !disabled and !invalid]] = ${BLOCK_RULES.length}) && ` +
      `([:len [${A} find where list="${BLOCK_NAME}" and comment="${BLOCK_PREFIX}" and !disabled]] = ${META_NETWORKS.length})) do={ :set royPf ($royPf . "${BLOCK_SUFFIX}") } } on-error={}`,
  ];
}

const removeLines = () => [
  `:do { ${F} remove [find where comment~"^${BLOCK_PREFIX} "] } on-error={}`,
  `:do { ${L} remove [find where name="${BLOCK_NAME}"] } on-error={}`,
  `:do { ${A} remove [find where list="${BLOCK_NAME}"] } on-error={}`,
];

/** Pone lo que falte; si la versión es otra, la reemplaza completa. Con el bloqueo apagado, lo retira. Solo toca objetos con estos nombres. */
function blockInstallLines(enabled = blockEnabled()) {
  if (!enabled) return removeLines();
  return [
    `:if ([:len [${F} find where chain="${BLOCK_CHAIN}"]] = 0) do={ :error "sin filtro de pago" }`,
    `:if ([:len [${L} find where name="${BLOCK_NAME}" and comment="${BLOCK_PREFIX} ${BLOCK_VERSION}"]] != 1) do={`,
    ...removeLines().map((l) => '  ' + l),
    `  ${L} add name="${BLOCK_NAME}" regexp="${BLOCK_REGEXP}" comment="${BLOCK_PREFIX} ${BLOCK_VERSION}"`,
    '}',
    `:foreach royNet in={${META_NETWORKS.map((n) => `"${n}"`).join(';')}} do={ :if ([:len [${A} find where list="${BLOCK_NAME}" and address=$royNet]] = 0) do={ ${A} add list="${BLOCK_NAME}" address=$royNet comment="${BLOCK_PREFIX}" } }`,
    ...BLOCK_RULES.map((rule, i) => `:if ([:len [${F} find where comment="${BLOCK_PREFIX} ${i + 1}"]] = 0) do={ ${F} add chain="${BLOCK_CHAIN}" ${rule} comment="${BLOCK_PREFIX} ${i + 1}" }`),
    // RouterOS marca las reglas recién creadas como inválidas por un instante: sin esta espera, la verificación diría que faltan.
    `:local royBw 0; :while (($royBw < 10) && ([:len [${F} find where comment~"^${BLOCK_PREFIX} " and invalid]] > 0)) do={ :delay 500ms; :set royBw ($royBw + 1) }`,
  ];
}

/** Decide cuándo enviarlo. Solo en memoria: el script es idempotente. */
function createPaymentBlock({ log = () => {}, now: clock = Date.now, minUptimeSec = MIN_UPTIME_SEC, retryMs = RETRY_MS } = {}) {
  const st = { missing: 0, missingAt: 0, tries: 0, sentAt: 0 };

  /** Resultado de la verificación que hace el propio router. Con el filtro v2, que solo deja pasar los pagos, no hace falta. */
  function onAck(stage, detail = '', now = clock()) {
    if (stage !== 'ready' || !/^ligero/.test(detail)) return;
    if (detail.endsWith(BLOCK_SUFFIX) === blockEnabled()) {
      if (st.tries) log(`[Bloqueo] el router confirma: ${blockEnabled() ? 'puesto' : 'retirado'}`);
      Object.assign(st, { missing: 0, tries: 0, sentAt: 0 });
      return;
    }
    if (now - st.missingAt >= COUNT_GAP_MS) { st.missing += 1; st.missingAt = now; }
  }

  /** ¿Va el bloqueo en este SYNC, en lugar de la verificación? Si no se confirma, reintenta cada vez más espaciado (de 5 minutos a 1 hora). */
  function due({ uptimeSec, calm }, now = clock()) {
    if (st.missing < MIN_MISSING || !calm || !(uptimeSec >= minUptimeSec)) return false;
    if (st.sentAt && now - st.sentAt < Math.min(MAX_RETRY_MS, retryMs * 2 ** (st.tries - 1))) return false;
    st.tries += 1; st.sentAt = now;
    log(`[Bloqueo] se envía al router (${blockEnabled() ? 'poner' : 'retirar'}), intento ${st.tries}`);
    return true;
  }

  return { onAck, due, _state: st };
}

module.exports = {
  createPaymentBlock, blockChecks, blockInstallLines, blockEnabled,
  BLOCK_NAME, BLOCK_PREFIX, BLOCK_SUFFIX, BLOCK_CHAIN, BLOCK_REGEXP, BLOCK_RULES, BLOCK_VERSION, META_NETWORKS, BLOCKED_NAMES, MIN_MISSING, RETRY_MS,
};
