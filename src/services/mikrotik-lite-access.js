'use strict';
/**
 * Filtro ligero del acceso de pago: comprar en línea desde el WiFi del sitio (allá no hay datos móviles) con el disco del router casi lleno.
 *
 * Por qué: el filtro v2 se perdió en el apagón del 8-dic-2026. Volver a instalarlo agrega 57 reglas y borra las 78 "drop v1", y en el
 * hEX S eso necesita más espacio del que hay: medido en CHR 7.25.1 desde el mismo estado, con 188 KB libres baja a 16 KB y con 120 KB
 * llena el disco y se pierden reglas. Esas 78 reglas ya están guardadas, así que se aprovechan y solo se agrega lo que falte: el perfil,
 * el enlace y LITE_RULES. No borra nada ni toca las reglas de los demás clientes. Con Chrome no bastan para bloquear redes sociales: de eso
 * se encarga mikrotik-payment-block.js.
 *
 * Diferencia con v2: durante la cortesía (5 minutos, 75 MB, 2 por día) también abren otras páginas y las aplicaciones de los bancos.
 * Nequi y DaviPlata lo necesitan, porque el pago se aprueba en la aplicación. Si el router tiene v2 completo, se usa v2.
 *
 * El complemento se envía si el router responde tres veces seguidas que falta, lleva 10 minutos encendido, tiene al menos 150 KB libres
 * y no ha tenido errores de guardado en 2 horas. Es idempotente; máximo tres envíos por arranque del servidor, cada 10 minutos.
 * ENABLE_PAYMENT_ACCESS_LITE=false lo apaga.
 */
const F = '/ip firewall filter';
const LITE_JUMP = 'ROYOTA checkout filter v1';
const LITE_CHAIN = 'royota-checkout-filter';
const LITE_PREFIX = 'ROYOTA checkout lite';
const LITE_BASE = 78;
const MAX_CLOCK_SEC = 100; // el usuario de cortesía vence por la hora del router: con más desfase duraría menos o no se crearía
const BASE_MATCH = 'chain="royota-checkout-filter" and comment~"^ROYOTA checkout drop v1 " and action=drop and !disabled';
const EXEMPT = '!(comment~"^ROYOTA exento ")'; // las reglas de los equipos autorizados van primero y solo aceptan su propia MAC
// Android cierra la ventana del portal en cuanto comprueba que hay internet, y eso cortaría el pago: se rechazan solo sus dos comprobaciones
// (HTTP a /generate_204 o /gen_204 y HTTPS a www.google.com). La de Apple pasa: el iPhone no cierra la ventana y sin ella no daría red a Nequi.
const LITE_RULES = [
  'action=reject reject-with=tcp-reset protocol=tcp dst-port=80 content="_204"',
  'action=reject reject-with=tcp-reset protocol=tcp dst-port=443 tls-host="www.google.com"',
];

const MIN_MISSING = 3; // verificaciones seguidas (hay una por minuto)
const COUNT_GAP_MS = 45_000;
const MIN_FREE = 150 * 1024;
const MIN_UPTIME_SEC = 600;
const REPORT_FRESH_MS = 20 * 60_000;
const QUIET_MS = 2 * 3600_000;
const RETRY_MS = 10 * 60_000;
const MAX_TRIES = 3;
const COLOMBIA_MS = 5 * 3600_000;

const liteEnabled = () => String(process.env.ENABLE_PAYMENT_ACCESS_LITE || 'true').toLowerCase() !== 'false';

const jumpProps = (profile) => `chain=forward action=jump jump-target="${LITE_CHAIN}" in-interface=bridge-hotspot src-address-list="${profile}"`;
const jumpMatch = (profile) => `comment="${LITE_JUMP}" and !disabled and chain="forward" and action=jump and jump-target="${LITE_CHAIN}" and in-interface="bridge-hotspot" and src-address-list="${profile}"`;
const firstForward = `[:pick [${F} find where chain="forward" and dynamic=no and !disabled and ${EXEMPT}] 0]`;

/** Comprobación de solo lectura. Usa checkoutState y royPf (qué falta), declaradas por quien la incluye. */
function liteChecks(profile, epochSec = Math.floor(Date.now() / 1000)) {
  return [
    `:local royDt (([:tonsec [:timestamp]] / 1000000000) - ${epochSec})`,
    `:if ($royDt > ${MAX_CLOCK_SEC} || $royDt < (0 - ${MAX_CLOCK_SEC})) do={ :set royPf ("reloj" . $royDt); :error "clock" }`,
    `:local royN [:len [${F} find where ${BASE_MATCH}]]`,
    `:if ($royN != ${LITE_BASE}) do={ :set royPf ("reglas" . $royN); :error "v1 rules" }`,
    `:local royLj [${F} find where ${jumpMatch(profile)}]`,
    ':if ([:len $royLj] != 1) do={ :set royPf ("enlace" . [:len $royLj]); :error "lite jump" }',
    `:local royLn [:len [${F} find where chain="${LITE_CHAIN}" and comment~"^${LITE_PREFIX} " and !disabled]]`,
    `:if ($royLn != ${LITE_RULES.length}) do={ :set royPf ("complemento" . $royLn); :error "lite rules" }`,
    `:if ([:tostr ${firstForward}] != [:tostr [:pick $royLj 0]]) do={ :set royPf "orden"; :error "lite order" }`,
    ':set royPf "ligero"',
    ':set checkoutState "ready"',
  ];
}

/** Solo agrega lo que falta. Si ya está completo no escribe nada en el router. */
function liteInstallLines(profile, rate) {
  const prof = `address-list="${profile}" add-mac-cookie=no shared-users=1 rate-limit="${rate}"`;
  return [
    `:local royN [:len [${F} find where ${BASE_MATCH}]]`,
    `:if ($royN != ${LITE_BASE}) do={ :set royPf ("reglas" . $royN); :error "v1 rules" }`,
    `:if ([:len [${F} find where comment~"^${LITE_PREFIX} "]] > ${LITE_RULES.length} || [:len [${F} find where comment="${LITE_JUMP}"]] > 1) do={ :set royPf "repetidas"; :error "duplicated" }`,
    `:local royPr [/ip hotspot user profile find where name="${profile}"]`,
    `:if ([:len $royPr] = 0) do={ /ip hotspot user profile add name="${profile}" ${prof} } else={ :if ([:len [/ip hotspot user profile find where name="${profile}" and address-list="${profile}" and rate-limit="${rate}" and shared-users=1]] = 0) do={ /ip hotspot user profile set $royPr ${prof} } }`,
    ...LITE_RULES.map((rule, i) => `:if ([:len [${F} find where comment="${LITE_PREFIX} ${i + 1}"]] = 0) do={ ${F} add chain="${LITE_CHAIN}" ${rule} comment="${LITE_PREFIX} ${i + 1}" }`),
    `:local royAntes [:pick [${F} find where chain="forward" and dynamic=no and comment!="${LITE_JUMP}" and ${EXEMPT}] 0]`,
    `:if ([:len [${F} find where comment="${LITE_JUMP}"]] = 0) do={ :if ([:len [:tostr $royAntes]] > 0) do={ ${F} add ${jumpProps(profile)} place-before=$royAntes comment="${LITE_JUMP}" } else={ ${F} add ${jumpProps(profile)} comment="${LITE_JUMP}" } }`,
    `:if ([:len [${F} find where ${jumpMatch(profile)}]] = 0) do={ ${F} set [find where comment="${LITE_JUMP}"] disabled=no ${jumpProps(profile)} }`,
    `:if ([:tostr ${firstForward}] != [:tostr [:pick [${F} find where comment="${LITE_JUMP}"] 0]]) do={ ${F} move [find where comment="${LITE_JUMP}"] $royAntes }`,
  ];
}

/** Hora del último error de guardado que informó el router (su reloj está en hora de Colombia), en ms; 0 si no hay. */
function errorAt(raw) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(raw || ''));
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) + COLOMBIA_MS : 0;
}

/** Decide cuándo enviar el complemento. Solo en memoria: el script es idempotente. */
function createLiteAccess({ log = () => {}, now: clock = Date.now, minUptimeSec = MIN_UPTIME_SEC, retryMs = RETRY_MS } = {}) {
  const st = { missing: 0, missingAt: 0, detail: '', tries: 0, sentAt: 0, rep: null };

  /** Reporte de memoria periódico del router. */
  function observe(rep, now = clock()) {
    if (rep) st.rep = { free: rep.free_hdd, v1: rep.v1_rules, errorAt: errorAt(rep.last_save_error), at: now };
  }

  /** Resultado de la verificación que hace el propio router. */
  function onAck(stage, detail = '', now = clock()) {
    if (!stage) return;
    if (detail !== st.detail) { st.detail = detail; log(`[Acceso] ${stage} ${detail}`.trim()); }
    if (stage !== 'configuration') { st.missing = 0; if (stage === 'ready') st.tries = 0; return; }
    if (now - st.missingAt >= COUNT_GAP_MS) { st.missing += 1; st.missingAt = now; }
  }

  /** Por qué todavía no; '' si toca. */
  function waitReason({ uptimeSec, calm }, now) {
    const r = st.rep;
    if (!liteEnabled()) return 'apagado';
    if (st.missing < MIN_MISSING) return 'no falta o falta confirmarlo';
    if (/^(reglas|repetidas|reloj)/.test(st.detail)) return `el complemento no lo resuelve: ${st.detail}`;
    if (st.tries >= MAX_TRIES || (st.sentAt && now - st.sentAt < retryMs)) return 'ya se envió';
    if (!calm) return 'hay trabajo en curso';
    if (!(uptimeSec >= minUptimeSec)) return 'el router arrancó hace poco';
    if (!r || now - r.at > REPORT_FRESH_MS || !Number.isFinite(r.free)) return 'falta un reporte reciente';
    if (r.free < MIN_FREE) return 'poco espacio en el disco del router';
    if (r.v1 !== LITE_BASE) return 'las reglas anteriores no están completas';
    if (r.errorAt && now - r.errorAt < QUIET_MS) return 'hubo errores de guardado';
    return '';
  }

  /** ¿Va el complemento en este SYNC, en lugar de la verificación? */
  function due(ctx, now = clock()) {
    if (waitReason(ctx, now)) return false;
    st.tries += 1; st.sentAt = now; st.missing = 0;
    log(`[Acceso] se envía el complemento del filtro ligero, intento ${st.tries}`);
    return true;
  }

  return { observe, onAck, due, waitReason, _state: st };
}

module.exports = {
  createLiteAccess, liteChecks, liteInstallLines, liteEnabled, errorAt,
  LITE_JUMP, LITE_CHAIN, LITE_PREFIX, LITE_BASE, LITE_RULES, MIN_MISSING, MIN_FREE, MIN_UPTIME_SEC, RETRY_MS, MAX_TRIES,
};
