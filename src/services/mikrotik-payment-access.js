'use strict';

const { liteChecks, liteInstallLines, liteEnabled, LITE_JUMP, LITE_PREFIX } = require('./mikrotik-lite-access');
const { blockChecks, blockInstallLines } = require('./mikrotik-payment-block');

const CHECKOUT_PROFILE = 'royota-checkout';
// Tiempo para pagar: desde que se crea la orden hasta que vence su enlace en Wompi. El 25 dic, con 3 minutos, un cliente envió
// su pago por Nequi a los 165 s y se quedó sin internet antes de aprobarlo en la aplicación. Ese día fueron 8 minutos unas horas;
// el dueño lo fijó en 5 para que no se use como internet gratis.
const CHECKOUT_TTL_MS = 5 * 60 * 1000;
const CHECKOUT_EFFECTIVE_SEC = CHECKOUT_TTL_MS / 1000;
const CHECKOUT_CLOCK_MARGIN_SEC = 120; // el reloj del router puede ir atrasado: el servidor ya lo exige a menos de 100 s
const CHECKOUT_BYTES = 75 * 1024 * 1024; // lo que cabe en 5 minutos a 2 Mbps: la sincronización de fondo no corta el pago antes de tiempo
const CHECKOUT_CODE = /^P[A-Z0-9]{10}$/;
const CHECKOUT_RATE = '2M/2M';
const JUMP_COMMENT = 'ROYOTA checkout filter v2';
const ACCESS_SYNC_MS = 60_000;
let lastSent = 0;
let lastProbeSent = 0;
let lastConfirmed = 0;
let state = 'pending';
let detail = ''; // qué filtro verificó el router (v2 o ligero) o qué le falta
let installArmed = false;

// ── Acceso de pago (v2): cortesía + lista PERMITIDA por nombre TLS (SNI) ─────────────────────────────────
// El usuario de cortesía (perfil `royota-checkout`) solo llega a los destinos HTTPS de esta lista; todo lo demás
// (redes sociales, video, descargas, HTTP, QUIC, otros puertos) se rechaza. Se instala por Cloud SYNC con comandos
// idempotentes y solo se declara "ready" cuando el propio router verifica su configuración (probe).
const FILTER_CHAIN_A = 'royota-checkout-a';
const FILTER_CHAIN_B = 'royota-checkout-b';
const MANGLE_CHAIN_A = 'royota-mark-a';
const MANGLE_CHAIN_B = 'royota-mark-b';
const MANGLE_JUMP_COMMENT = 'ROYOTA checkout mark v2';
const CONN_MARK = 'royota-pay-ok';
const RULE_PREFIX = 'ROYOTA checkout v2';
const DNS_PREFIX = 'ROYOTA courtesy dns v2';
const DNS_RATE = '30,15:packet'; // consultas/s permitidas por usuario de cortesía hacia el DNS del router (reduce túneles por DNS)
const CONN_LIMIT = 100; // máximo de conexiones simultáneas por usuario de cortesía
const MAX_INSTALL_ATTEMPTS = 10;
let installAttempts = 0;
let rollbackArmed = false;

// Destinos necesarios para pagar con Wompi (tarjeta, PSE, Nequi, Bancolombia) y volver al portal.
const PAYMENT_ALLOWED_HOSTS = [
  // Portal y API de ROYOTA (retorno del pago y consulta de la ficha)
  'royota.dctelematica.com', 'royota-bot.onrender.com',
  // Wompi (página de pago, API, recursos)
  'wompi.co', '*.wompi.co', 'wompi.com', '*.wompi.com',
  // Antifraude y tarjetas (3-D Secure / Click to Pay)
  '*.clearsale.com.br', '*.mastercard.com', '*.visa.com', '*.visa.com.co',
  '*.cardinalcommerce.com', '*.cybersource.com', '*.redeban.com', '*.credibanco.com', '*.3dsecure.io',
  // PSE / ACH Colombia
  'pse.com.co', '*.pse.com.co', '*.achcolombia.com.co',
  // Nequi, Daviplata y Bancolombia
  '*.nequi.com.co', '*.nequi.com', '*.daviplata.com', '*.bancolombia.com', '*.grupobancolombia.com',
  // Bancos habituales de PSE
  '*.davivienda.com', '*.bancodebogota.com', '*.bancodebogota.com.co', '*.bbva.com.co', '*.bancopopular.com.co',
  '*.bancooccidente.com.co', '*.avvillas.com.co', '*.bancocajasocial.com', '*.scotiabankcolpatria.com',
  '*.itau.co', '*.bancofalabella.com.co', '*.bancoagrario.gov.co', '*.bancow.com.co', '*.lulobank.com',
  '*.nu.com.co', '*.movii.com.co', '*.coopcentral.com.co', '*.gnbsudameris.com.co', '*.bancamia.com.co',
  '*.bancounion.com.co', '*.mibanco.com.co', '*.serfinanza.com.co',
];
const HOST_PATTERN = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** Lista efectiva: base + extras de PAYMENT_ACCESS_EXTRA_HOSTS (coma), validadas y sin duplicados. */
function allowedHosts(extra = process.env.PAYMENT_ACCESS_EXTRA_HOSTS) {
  const extras = String(extra || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const h of [...PAYMENT_ALLOWED_HOSTS, ...extras]) {
    if (!HOST_PATTERN.test(h) || seen.has(h)) continue;
    seen.add(h);
    out.push(h);
  }
  return out;
}

function listHash(hosts) {
  let h = 5381;
  for (const ch of hosts.join('|')) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0;
  return h.toString(16).padStart(8, '0');
}

/**
 * Dos listas (en orden):
 *  - mangle: marca la CONEXIÓN cuando el SNI de TLS es un destino permitido (tls-host solo coincide en el paquete con el SNI,
 *    por eso hay que marcar la conexión para dejar pasar el resto de sus paquetes);
 *  - filter: handshake TCP 443 (SYN y el ACK pequeño inicial), conexiones marcadas, reset TCP al resto y descarte total.
 */
function dnsRules() {
  const base = `in-interface=bridge-hotspot src-address-list=${CHECKOUT_PROFILE}`;
  return [
    `action=accept protocol=udp dst-port=53 limit=${DNS_RATE} ${base}`,
    `action=drop protocol=udp dst-port=53 ${base}`,
    `action=drop protocol=tcp dst-port=53 ${base}`,
  ];
}

function buildChainRules(hosts = allowedHosts()) {
  const hash = listHash(hosts);
  const mangleRules = [
    ...hosts.map((h) => `action=mark-connection new-connection-mark=${CONN_MARK} passthrough=no protocol=tcp dst-port=443 tls-host="${h}"`),
    'action=passthrough',
  ];
  const filterRules = [
    `action=drop protocol=tcp connection-limit=${CONN_LIMIT},32`,
    'action=accept protocol=tcp dst-port=443 tcp-flags=syn',
    'action=accept protocol=tcp dst-port=443 tcp-flags=ack connection-bytes=0-400 packet-size=0-64',
    `action=accept protocol=tcp dst-port=443 connection-mark=${CONN_MARK}`,
    'action=reject protocol=tcp reject-with=tcp-reset',
    'action=drop',
  ];
  return {
    hosts, hash, mangleRules, filterRules,
    mangleTotal: mangleRules.length, filterTotal: filterRules.length,
    mangleEnd: `${RULE_PREFIX} end ${hash}`, filterEnd: `${RULE_PREFIX} end ${hash}`,
  };
}

function readPersistedAccessStatus() {
  try {
    const { getSettings } = require('../database');
    const st = getSettings();
    const persistedAt = Number(st.payment_access_confirmed_at || 0);
    const persistedState = String(st.payment_access_state || '');
    if (persistedAt > lastConfirmed && ACK_STATES.includes(persistedState)) {
      lastConfirmed = persistedAt;
      state = persistedState;
    }
  } catch (_) {}
}

function persistAccessStatus(nextState, nextConfirmedMs) {
  try {
    const { setSettings } = require('../database');
    setSettings({
      payment_access_state: nextState,
      payment_access_confirmed_at: String(nextConfirmedMs || 0),
    });
  } catch (_) {}
}

const ACK_STATES = ['ready', 'fasttrack', 'ipv6', 'configuration', 'removed'];

function paymentAccessStatus() {
  readPersistedAccessStatus();
  return {
    ready: state === 'ready' && Date.now() - lastConfirmed < 3 * ACCESS_SYNC_MS,
    state,
    lastConfirmed: lastConfirmed ? new Date(lastConfirmed).toISOString() : null,
    detail,
  };
}

/** El estado si es uno de los esperados; '' si no. */
const ackStage = (s) => (ACK_STATES.includes(String(s || '')) ? String(s) : '');

function acknowledgePaymentAccess(stage, what = '') {
  if (!ACK_STATES.includes(stage)) return;
  state = stage;
  detail = /^[a-z0-9-]{1,20}$/.test(what) ? what : '';
  if (stage === 'ready') lastConfirmed = Date.now();
  // Una instalación confirmada, bloqueada por la configuración del router o retirada deja de reenviarse.
  if (stage !== 'configuration') installArmed = false;
  persistAccessStatus(state, lastConfirmed);
}

function armPaymentAccessInstall() {
  installArmed = true;
  installAttempts = 0;
  rollbackArmed = false;
  lastSent = 0;
}

function armPaymentAccessRollback() {
  rollbackArmed = true;
  installArmed = false;
  lastSent = 0;
}

/** Interruptor propio (no usa el general de infraestructura): solo habilita instalar o revertir ESTE filtro. */
function paymentAccessInstallEnabled() {
  return process.env.ENABLE_PAYMENT_ACCESS_INSTALL === 'true';
}

function paymentAccessInstallDue() {
  if (!paymentAccessInstallEnabled() || !installArmed) return false;
  if (installAttempts >= MAX_INSTALL_ATTEMPTS) { installArmed = false; return false; }
  if (Date.now() - lastSent < ACCESS_SYNC_MS) return false;
  lastSent = Date.now();
  installAttempts += 1; // se reenvía (idempotente) hasta que el router confirme "ready" o falle de forma definitiva
  return true;
}

function paymentAccessRollbackDue() {
  if (!paymentAccessInstallEnabled() || !rollbackArmed) return false;
  if (Date.now() - lastSent < ACCESS_SYNC_MS) return false;
  lastSent = Date.now();
  return true;
}

function paymentAccessProbeDue() {
  if (Date.now() - lastProbeSent < ACCESS_SYNC_MS) return false;
  lastProbeSent = Date.now();
  return true;
}

/** Requisitos comunes a los dos filtros: puente y hotspot activos, sin FastTrack ni IPv6, y el perfil de cortesía. */
function baseChecks() {
  return [
    '    :if ([:len [/interface find where name="bridge-hotspot"]] != 1) do={ :error "Hotspot interface unavailable" }',
    '    :if ([:len [/ip hotspot find where interface="bridge-hotspot" and !disabled]] < 1) do={ :error "Hotspot server unavailable" }',
    '    :if ([:len [/ip firewall filter find where chain="forward" and action="fasttrack-connection" and !disabled]] > 0) do={',
    '      :set checkoutState "fasttrack"; :error "FastTrack enabled"',
    '    }',
    '    :local royV6 0',
    '    :do { :set royV6 [:len [/ipv6 address find where interface="bridge-hotspot" and global]] } on-error={ :set royV6 0 }',
    '    :if ($royV6 > 0) do={ :set checkoutState "ipv6"; :error "IPv6 enabled on hotspot" }',
    `    :if ([:len [/ip hotspot user profile find where name="${CHECKOUT_PROFILE}" and address-list="${CHECKOUT_PROFILE}" and rate-limit="${CHECKOUT_RATE}" and shared-users=1]] != 1) do={ :error "Checkout profile unavailable" }`,
  ];
}

/** Verificación REAL en el router. Deja checkoutState en "ready" solo si TODO coincide con lo esperado. */
function verificationLines(plan = buildChainRules()) {
  const chainCheck = (jumpVar, tgtVar, chainA, chainB, total, endComment, endAction, label, table) => [
    `    :if ([:len $${jumpVar}] != 1) do={ :error "${label} jump unavailable" }`,
    `    :local ${tgtVar} [/ip firewall ${table} get [:pick $${jumpVar} 0] jump-target]`,
    `    :if ($${tgtVar} != "${chainA}" && $${tgtVar} != "${chainB}") do={ :error "${label} chain unknown" }`,
    `    :if ([:len [/ip firewall ${table} find where chain=$${tgtVar} and comment~"^${RULE_PREFIX}" and !disabled]] != ${total}) do={ :error "${label} rules incomplete" }`,
    `    :if ([:len [/ip firewall ${table} find where chain=$${tgtVar} and comment="${endComment}" and action=${endAction}]] != 1) do={ :error "${label} rules outdated" }`,
  ];
  return [
    ...baseChecks(),
    `    :local royJmp [/ip firewall filter find where comment="${JUMP_COMMENT}" and !disabled and chain="forward" and action=jump and in-interface="bridge-hotspot" and src-address-list="${CHECKOUT_PROFILE}"]`,
    ...chainCheck('royJmp', 'royTgt', FILTER_CHAIN_A, FILTER_CHAIN_B, plan.filterTotal, plan.filterEnd, 'drop', 'Checkout filter', 'filter'),
    `    :if ([:len [/ip firewall filter find where chain="input" and comment~"^${DNS_PREFIX}" and !disabled]] != 3) do={ :error "DNS limit rules incomplete" }`,
    '    :local royFirst [:pick [/ip firewall filter find where chain="forward" and dynamic=no and !disabled] 0]',
    '    :if ([:tostr $royFirst] != [:tostr [:pick $royJmp 0]]) do={ :error "Checkout filter not first" }',
    `    :local royMj [/ip firewall mangle find where comment="${MANGLE_JUMP_COMMENT}" and !disabled and chain="prerouting" and action=jump and in-interface="bridge-hotspot" and src-address-list="${CHECKOUT_PROFILE}"]`,
    ...chainCheck('royMj', 'royMt', MANGLE_CHAIN_A, MANGLE_CHAIN_B, plan.mangleTotal, plan.mangleEnd, 'passthrough', 'Checkout mark', 'mangle'),
    '    :set checkoutState "ready"',
  ];
}

function ackFetch(ackUrl, token, varName = 'checkoutState', detailVar = '') {
  const sep = ackUrl.includes('?') ? '&' : '?';
  const hdr = token ? ` http-header-field="X-Sync-Token:${token}"` : '';
  return `:do { /tool fetch url=("${ackUrl}${sep}payment_access=" . $${varName}${detailVar ? ` . "&pf=" . $${detailVar}` : ''})${hdr} check-certificate=yes output=none } on-error={}`;
}

/** Solo lectura: verifica el filtro v2 y, si no está, el ligero (mikrotik-lite-access.js) y su bloqueo (mikrotik-payment-block.js). */
function buildPaymentAccessProbe(ackUrl, token = '') {
  return [
    ':do {',
    '  :local checkoutState "configuration";',
    '  :local royPf "requisitos";',
    '  :do {',
    ...verificationLines(),
    '    :set royPf "v2"',
    '  } on-error={};',
    ...(liteEnabled() ? [
      '  :if ($checkoutState = "configuration") do={ :do {',
      ...baseChecks(),
      ...[...liteChecks(CHECKOUT_PROFILE), ...blockChecks()].map((l) => '    ' + l),
      '  } on-error={} };',
    ] : []),
    `  ${ackFetch(ackUrl, token, 'checkoutState', 'royPf')};`,
    '} on-error={}',
  ].join('\n');
}

/** Complemento del filtro ligero: agrega solo lo que falte y termina con la misma verificación. No borra nada. */
function buildLiteInstall(ackUrl, token = '') {
  return [
    ':do {',
    '  :local checkoutState "configuration";',
    '  :local royPf "requisitos";',
    '  :do {',
    '    :if ([:len [/interface find where name="bridge-hotspot"]] != 1) do={ :error "Hotspot interface unavailable" }',
    '    :if ([:len [/ip firewall filter find where chain="forward" and action="fasttrack-connection" and !disabled]] > 0) do={ :set checkoutState "fasttrack"; :error "FastTrack enabled" }',
    ...liteInstallLines(CHECKOUT_PROFILE, CHECKOUT_RATE).map((l) => '    ' + l),
    '  } on-error={};',
    '  :if ($checkoutState = "configuration" && $royPf = "requisitos") do={ :do {',
    ...baseChecks(),
    ...[...liteChecks(CHECKOUT_PROFILE), ...blockChecks()].map((l) => '    ' + l),
    '  } on-error={} };',
    `  ${ackFetch(ackUrl, token, 'checkoutState', 'royPf')};`,
    '} on-error={}',
  ].join('\n');
}

/** Pone el bloqueo durante el pago (o lo retira, si está apagado) y termina con la verificación completa. */
function buildBlockInstall(ackUrl, token = '') {
  return [':do {', ...blockInstallLines().map((l) => '  ' + l), '} on-error={};', buildPaymentAccessProbe(ackUrl, token)].join('\n');
}

/**
 * Instalación idempotente. Construye las listas en las cadenas inactivas (a/b) de filter y mangle, cambia los saltos
 * y solo después borra las cadenas anteriores: no hay momento sin filtro. No toca DHCP, rutas, NAT, interfaces,
 * perfiles ni usuarios de fichas.
 */
function buildPaymentAccessInstall(ackUrl, token = '') {
  const plan = buildChainRules();
  const swap = (table, jumpComment, chainA, chainB, prefixVar, rules, endComment, jumpLines) => {
    const L = [];
    L.push(`  :local ${prefixVar}Jmp [/ip firewall ${table} find where comment="${jumpComment}"]`);
    L.push(`  :local ${prefixVar}Cur ""`);
    L.push(`  :if ([:len $${prefixVar}Jmp] > 0) do={ :set ${prefixVar}Cur [/ip firewall ${table} get [:pick $${prefixVar}Jmp 0] jump-target] }`);
    L.push(`  :local ${prefixVar}Next "${chainA}"`);
    L.push(`  :if ($${prefixVar}Cur = "${chainA}") do={ :set ${prefixVar}Next "${chainB}" }`);
    L.push(`  :local ${prefixVar}Done (([:len [/ip firewall ${table} find where chain=$${prefixVar}Cur and comment="${endComment}"]] = 1) && ([:len [/ip firewall ${table} find where chain=$${prefixVar}Cur and comment~"^${RULE_PREFIX}" and !disabled]] = ${rules.length}))`);
    L.push(`  :if (!$${prefixVar}Done) do={`);
    L.push(`    :do { /ip firewall ${table} remove [find where chain=$${prefixVar}Next] } on-error={}`);
    rules.forEach((rule, index) => {
      const comment = index === rules.length - 1 ? endComment : `${RULE_PREFIX} ${index + 1}`;
      L.push(`    /ip firewall ${table} add chain=$${prefixVar}Next ${rule} comment="${comment}"`);
    });
    L.push(`    :set ${prefixVar}Cur $${prefixVar}Next`);
    L.push('  }');
    L.push(...jumpLines);
    return L;
  };
  const jumpLines = (table, jumpComment, parent, extra, prefixVar, firstFilter) => [
    `  :local ${prefixVar}First [:pick [/ip firewall ${table} find where chain="${parent}" and dynamic=no and comment!="${jumpComment}"] 0]`,
    `  :if ([:len $${prefixVar}Jmp] = 0) do={`,
    `    :if ([:len [:tostr $${prefixVar}First]] > 0) do={ /ip firewall ${table} add chain=${parent} action=jump jump-target=$${prefixVar}Cur ${extra} place-before=$${prefixVar}First comment="${jumpComment}" } else={ /ip firewall ${table} add chain=${parent} action=jump jump-target=$${prefixVar}Cur ${extra} comment="${jumpComment}" }`,
    '  } else={',
    `    /ip firewall ${table} set $${prefixVar}Jmp disabled=no chain=${parent} action=jump jump-target=$${prefixVar}Cur ${extra}`,
    `    :if ([:tostr [:pick $${prefixVar}Jmp 0]] != [:tostr [:pick [/ip firewall ${table} find where chain="${parent}" and dynamic=no] 0]]) do={ :do { /ip firewall ${table} move $${prefixVar}Jmp $${prefixVar}First } on-error={} }`,
    '  }',
    `  :if ($${prefixVar}Cur = "${firstFilter[0]}") do={ :do { /ip firewall ${table} remove [find where chain="${firstFilter[1]}"] } on-error={} } else={ :do { /ip firewall ${table} remove [find where chain="${firstFilter[0]}"] } on-error={} }`,
  ];
  const extra = `in-interface=bridge-hotspot src-address-list="${CHECKOUT_PROFILE}"`;
  const lines = [
    ':do {',
    ':local checkoutState "configuration"',
    ':do {',
    '  :if ([:len [/interface find where name="bridge-hotspot"]] != 1) do={ :error "Hotspot interface unavailable" }',
    '  :if ([:len [/ip firewall filter find where chain="forward" and action="fasttrack-connection" and !disabled]] > 0) do={',
    '    :set checkoutState "fasttrack"; :error "FastTrack enabled"',
    '  }',
    `  :local royProfile [/ip hotspot user profile find where name="${CHECKOUT_PROFILE}"]`,
    `  :if ([:len $royProfile] = 0) do={ /ip hotspot user profile add name="${CHECKOUT_PROFILE}" address-list="${CHECKOUT_PROFILE}" add-mac-cookie=no shared-users=1 rate-limit="${CHECKOUT_RATE}" } else={ /ip hotspot user profile set $royProfile address-list="${CHECKOUT_PROFILE}" add-mac-cookie=no shared-users=1 rate-limit="${CHECKOUT_RATE}" }`,
    // 1) Marcas de conexión por SNI permitido (mangle) primero: así, cuando el filtro empiece a exigir la marca, ya existe.
    ...swap('mangle', MANGLE_JUMP_COMMENT, MANGLE_CHAIN_A, MANGLE_CHAIN_B, 'royM', plan.mangleRules, plan.mangleEnd,
      jumpLines('mangle', MANGLE_JUMP_COMMENT, 'prerouting', extra, 'royM', [MANGLE_CHAIN_A, MANGLE_CHAIN_B])),
    // 2) Filtro: handshake, conexiones marcadas, reset del resto.
    ...swap('filter', JUMP_COMMENT, FILTER_CHAIN_A, FILTER_CHAIN_B, 'royF', plan.filterRules, plan.filterEnd,
      jumpLines('filter', JUMP_COMMENT, 'forward', extra, 'royF', [FILTER_CHAIN_A, FILTER_CHAIN_B])),
    // Límite de DNS hacia el router para usuarios de cortesía (no hay otro DNS alcanzable: el filtro forward solo deja pasar HTTPS por SNI).
    `  :do { /ip firewall filter remove [find where comment~"^${DNS_PREFIX}"] } on-error={}`,
    '  :local royInFirst [:pick [/ip firewall filter find where chain="input" and dynamic=no] 0]',
    ...dnsRules().map((r, i) => `  :if ([:len [:tostr $royInFirst]] > 0) do={ /ip firewall filter add chain=input ${r} place-before=$royInFirst comment="${DNS_PREFIX} ${i + 1}" } else={ /ip firewall filter add chain=input ${r} comment="${DNS_PREFIX} ${i + 1}" }`),
    '  :local royOld [/ip firewall filter find where comment~"^ROYOTA checkout drop v1"]',
    '  :if ([:len $royOld] > 0) do={ /ip firewall filter remove $royOld }',
    // Verificación real; si algo no coincide, queda "configuration" (o fasttrack/ipv6) y NO se acepta cortesía.
    '  :do {',
    ...verificationLines(plan).map((l) => '  ' + l),
    '  } on-error={}',
    '} on-error={}',
    ackFetch(ackUrl, token),
    '} on-error={}',
  ];
  return lines.join('\n');
}

/** Reversión específica: solo lo creado por ROYOTA para el acceso de pago. No toca fichas, DHCP, rutas, NAT ni interfaces. */
function buildPaymentAccessRollback(ackUrl, token = '') {
  return [
    ':do {',
    ':local checkoutState "configuration"',
    ':do {',
    `  :do { /ip firewall filter remove [find where comment="${JUMP_COMMENT}"] } on-error={}`,
    `  :do { /ip firewall mangle remove [find where comment="${MANGLE_JUMP_COMMENT}"] } on-error={}`,
    `  :do { /ip firewall filter remove [find where chain="${FILTER_CHAIN_A}"] } on-error={}`,
    `  :do { /ip firewall filter remove [find where chain="${FILTER_CHAIN_B}"] } on-error={}`,
    `  :do { /ip firewall mangle remove [find where chain="${MANGLE_CHAIN_A}"] } on-error={}`,
    `  :do { /ip firewall mangle remove [find where chain="${MANGLE_CHAIN_B}"] } on-error={}`,
    `  :do { /ip firewall filter remove [find where comment~"^${DNS_PREFIX}"] } on-error={}`,
    '  :do { /ip firewall filter remove [find where comment~"^ROYOTA checkout drop v1"] } on-error={}',
    '  :do { /ip firewall filter remove [find where comment="ROYOTA checkout filter v1"] } on-error={}',
    `  :do { /ip firewall filter remove [find where comment~"^${LITE_PREFIX} "] } on-error={}`,
    `  :foreach royUser in=[/ip hotspot user find where profile="${CHECKOUT_PROFILE}" and comment~"^PAYPOOL CHECKOUT "] do={`,
    '    :local royName [/ip hotspot user get $royUser name]',
    '    :do { /ip hotspot active remove [find where user=$royName] } on-error={}',
    '    :do { /ip hotspot cookie remove [find where user=$royName] } on-error={}',
    '    :do { /ip hotspot user remove $royUser } on-error={}',
    '  }',
    `  :if ([:len [/ip hotspot user find where profile="${CHECKOUT_PROFILE}"]] = 0) do={ :do { /ip hotspot user profile remove [find where name="${CHECKOUT_PROFILE}"] } on-error={} }`,
    `  :if ([:len [/ip firewall filter find where comment="${JUMP_COMMENT}"]] = 0 && [:len [/ip firewall mangle find where comment="${MANGLE_JUMP_COMMENT}"]] = 0) do={ :set checkoutState "removed" }`,
    '} on-error={}',
    ackFetch(ackUrl, token),
    '} on-error={}',
  ].join('\n');
}

function buildCheckoutUser(op, ackUrl, token = '') {
  const sep = ackUrl.includes('?') ? '&' : '?';
  const hdr = token ? ` http-header-field="X-Sync-Token:${token}"` : '';
  const { code, mac, op_id: id } = op;
  const expires = Math.floor(Date.parse(op.expires_at) / 1000);
  if (!CHECKOUT_CODE.test(code) || !/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac) ||
      id !== `CHECKOUT_${code}` || !Number.isSafeInteger(expires) || expires * 1000 <= Date.now()) return null;

  // El acceso del restaurante es más corto que el de compra; nunca puede ser más largo.
  const limit = Number.isInteger(op.limit_sec) && op.limit_sec >= 60 ? Math.min(op.limit_sec, CHECKOUT_EFFECTIVE_SEC) : CHECKOUT_EFFECTIVE_SEC;
  const comment = `PAYPOOL CHECKOUT ${expires}`;
  return [
    ':do {',
    `  :local remaining (${expires} - ([:tonsec [:timestamp]] / 1000000000))`,
    `  :if ($remaining <= 0 || $remaining > ${CHECKOUT_EFFECTIVE_SEC + CHECKOUT_CLOCK_MARGIN_SEC}) do={ :error "Checkout expired" }`,
    `  :local effLimit $remaining`,
    `  :if ($effLimit > ${limit}) do={ :set effLimit ${limit} }`,
    '  :if ([:len [/ip firewall filter find where chain="forward" and action="fasttrack-connection" and !disabled]] > 0) do={ :error "FastTrack enabled" }',
    `  :if ([:len [/ip firewall filter find where (comment="${JUMP_COMMENT}" or comment="${LITE_JUMP}") and !disabled]] = 0) do={ :error "Checkout filter unavailable" }`,
    `  :if ([:len [/ip hotspot user profile find where name="${CHECKOUT_PROFILE}" and address-list="${CHECKOUT_PROFILE}"]] != 1) do={ :error "Checkout profile unavailable" }`,
    `  :local checkoutUser [/ip hotspot user find where name="${code}"]`,
    '  :if ([:len $checkoutUser] = 0) do={',
    `    /ip hotspot user add name="${code}" password="${code}" mac-address="${mac}" profile="${CHECKOUT_PROFILE}" limit-uptime=[:totime ($effLimit . "s")] limit-bytes-total=${CHECKOUT_BYTES} comment="${comment}"`,
    '  } else={',
    `    :if ([:len [/ip hotspot user find where name="${code}" and profile="${CHECKOUT_PROFILE}" and mac-address="${mac}" and comment="${comment}"]] != 1) do={ :error "Checkout user already exists" }`,
    '  }',
    `  /tool fetch url="${ackUrl}${sep}q=${id}&pc=${code}"${hdr} check-certificate=yes output=none`,
    '} on-error={}',
  ].join('\n');
}

function buildCheckoutCleanup(ackUrl = '', token = '') {
  const sep = ackUrl.includes('?') ? '&' : '?';
  const hdr = token ? ` http-header-field="X-Sync-Token:${token}"` : '';
  const reportBlock = ackUrl ? [
    '  :local royAp "";',
    `  :foreach actCheckout in=[/ip hotspot active find where profile="${CHECKOUT_PROFILE}"] do={`,
    '    :local uName [/ip hotspot active get $actCheckout user];',
    '    :local uUpSec [:tonum [/ip hotspot active get $actCheckout uptime]];',
    '    :if ([:typeof $uUpSec] != "num") do={ :set uUpSec 0 };',
    '    :set royAp ($royAp . $uName . "~" . $uUpSec . ",");',
    '    :local uId [/ip hotspot user find where name=$uName];',
    '    :if ([:len $uId] = 1) do={',
    '      :local uCmt [/ip hotspot user get $uId comment];',
    '      :if ([:pick $uCmt 0 17] = "PAYPOOL CHECKOUT ") do={',
    '        :local curExp [:tonum [:pick $uCmt 17 [:len $uCmt]]];',
    `        :local effExp ($now - $uUpSec + ${CHECKOUT_EFFECTIVE_SEC});`,
    '        :if ([:typeof $curExp] = "num" && $curExp > $effExp) do={',
    '          /ip hotspot user set $uId comment=("PAYPOOL CHECKOUT " . $effExp);',
    '        };',
    '      };',
    '    };',
    '  };',
    `  :if ([:len $royAp] > 0) do={ /tool fetch url=("${ackUrl}${sep}ap=" . $royAp)${hdr} check-certificate=yes output=none };`,
  ] : [];
  return [
    ':do {',
    '  :local now ([:tonsec [:timestamp]] / 1000000000)',
    ...reportBlock,
    `  :foreach checkoutUser in=[/ip hotspot user find where profile="${CHECKOUT_PROFILE}"] do={`,
    '    :local checkoutComment [/ip hotspot user get $checkoutUser comment]',
    '    :if ([:pick $checkoutComment 0 17] = "PAYPOOL CHECKOUT ") do={',
    '      :local expires [:tonum [:pick $checkoutComment 17 [:len $checkoutComment]]]',
    '      :if ([:typeof $expires] = "num" && $expires <= $now) do={',
    '        :local checkoutName [/ip hotspot user get $checkoutUser name]',
    '        :foreach sessionId in=[/ip hotspot active find where user=$checkoutName] do={ /ip hotspot active remove $sessionId }',
    '        :foreach cookieId in=[/ip hotspot cookie find where user=$checkoutName] do={ /ip hotspot cookie remove $cookieId }',
    '        /ip hotspot user remove $checkoutUser',
    '      }',
    '    }',
    '  }',
    '} on-error={}',
  ].join('\n');
}

module.exports = {
  CHECKOUT_PROFILE,
  CHECKOUT_TTL_MS,
  CHECKOUT_CODE,
  paymentAccessStatus,
  armPaymentAccessInstall,
  acknowledgePaymentAccess,
  ackStage,
  paymentAccessInstallDue,
  paymentAccessProbeDue,
  buildPaymentAccessProbe,
  buildLiteInstall,
  buildBlockInstall,
  buildPaymentAccessInstall,
  buildPaymentAccessRollback,
  armPaymentAccessRollback,
  paymentAccessInstallEnabled,
  paymentAccessRollbackDue,
  buildChainRules,
  dnsRules,
  DNS_PREFIX,
  CONN_LIMIT,
  allowedHosts,
  PAYMENT_ALLOWED_HOSTS,
  buildCheckoutUser,
  buildCheckoutCleanup,
};
