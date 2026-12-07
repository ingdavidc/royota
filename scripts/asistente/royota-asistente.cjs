#!/usr/bin/env node
'use strict';
/**
 * ASISTENTE DE INSTALACIÓN ROYOTA (local). Sin dependencias (solo Node 18+). SIN credenciales incorporadas.
 *
 * DESARMADO POR DEFECTO: sin --ejecutar solo LEE y MUESTRA lo que haría. Con --ejecutar exige escribir una frase de confirmación
 * por etapa. No avanza solo: si falta un ACK, una condición de seguridad no se cumple o el estado real del router es incierto,
 * SE DETIENE (código de salida 3) y no repite ni revierte por su cuenta.
 *
 * Variables de entorno:  ROYOTA_URL (por defecto https://royota-bot.onrender.com)   ROYOTA_USUARIO   ROYOTA_CLAVE
 *                        (si faltan, se piden por teclado; la clave se escribe sin eco)
 * Uso:  node royota-asistente.cjs ayuda
 */
const readline = require('node:readline');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');

const URL_BASE = (process.env.ROYOTA_URL || 'https://royota-bot.onrender.com').replace(/\/+$/, '');
const ACK_WAIT_MS = Number(process.env.ROYOTA_ESPERA_ACK_MS) || 6 * 60_000;
const POLL_MS = Number(process.env.ROYOTA_POLL_MS) || 10_000;
const DIR = path.join(os.homedir(), '.royota-asistente');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const args = process.argv.slice(2);
const cmd = args[0] || 'ayuda';
const EXEC = args.includes('--ejecutar');
const flag = (n) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : undefined; };

class Parada extends Error { constructor(msg, code = 3) { super(msg); this.code = code; } }
const log = (m) => { console.log(m); try { fs.mkdirSync(DIR, { recursive: true }); fs.appendFileSync(path.join(DIR, 'registro.log'), `${new Date().toISOString()} ${String(m).replace(/\s+/g, ' ')}\n`); } catch (_) { /* sin registro */ } };
const ok = (m) => log('  [OK]   ' + m);
const bad = (m) => log('  [FALLA] ' + m);
const info = (m) => log('  ' + m);

// ── E/S ──────────────────────────────────────────────────────────────────────────────────
function preguntar(texto, oculto = false) {
  return new Promise((resolve) => {
    const tty = Boolean(process.stdin.isTTY);
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: tty });
    if (oculto && tty) { rl._writeToOutput = (s) => { if (s.includes(texto)) process.stdout.write(s); }; }
    let respondido = false;
    rl.on('close', () => { if (!respondido) resolve(''); }); // entrada cerrada sin respuesta = NO confirmado
    rl.question(texto, (a) => { respondido = true; rl.close(); if (oculto) process.stdout.write('\n'); resolve(a); });
  });
}
async function confirmar(frase) {
  if (process.env.ROYOTA_CONFIRMACION_AUTOMATICA) throw new Parada('La confirmación no puede automatizarse: la escribe el propietario.');
  const r = await preguntar(`\n  Para continuar escriba exactamente: ${frase}\n  > `);
  if (r.trim() !== frase) throw new Parada('Confirmación incorrecta: no se hizo ningún cambio.', 2);
}

// ── API ──────────────────────────────────────────────────────────────────────────────────
let TOKEN = null;
async function api(method, ruta, body, { auth = true, timeout = 60_000 } = {}) {
  const r = await fetch(URL_BASE + ruta, {
    method, signal: AbortSignal.timeout(timeout),
    headers: { 'Content-Type': 'application/json', ...(auth && TOKEN ? { Authorization: 'Bearer ' + TOKEN } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null; const t = await r.text(); try { data = t ? JSON.parse(t) : null; } catch (_) { data = { raw: t.slice(0, 200) }; }
  return { status: r.status, data };
}
// La llave web de Firebase es PUBLICA: se lee en ejecucion de la configuracion publicada del portal (o de ROYOTA_FIREBASE_KEY).
async function llaveFirebase() {
  if (process.env.ROYOTA_FIREBASE_KEY) return process.env.ROYOTA_FIREBASE_KEY;
  const base = process.env.ROYOTA_PORTAL || 'https://royota.dctelematica.com';
  const r = await fetch(base + '/js/config.js', { signal: AbortSignal.timeout(30_000) });
  const m = /apiKey:s*["']([^"']+)["']/.exec(await r.text());
  return m ? m[1] : null;
}
async function login() {
  const user = process.env.ROYOTA_USUARIO || await preguntar('Usuario administrador (correo): ');
  const pass = process.env.ROYOTA_CLAVE || await preguntar('Clave: ', true);
  TOKEN = null;
  // 1) Firebase Authentication (el que usa el portal). El backend verifica el token y la lista blanca.
  try {
    const fr = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + encodeURIComponent(await llaveFirebase()), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({ email: user, password: pass, returnSecureToken: true }),
    });
    const fd = await fr.json().catch(() => null);
    if (fr.status === 200 && fd && fd.idToken) TOKEN = fd.idToken;
  } catch (_) { /* se prueba el sistema antiguo */ }
  // 2) Respaldo: administradores antiguos
  if (!TOKEN) {
    const r = await api('POST', '/api/auth/login', { username: user, password: pass }, { auth: false });
    if (r.status === 200 && r.data && r.data.token) TOKEN = r.data.token;
  }
  if (!TOKEN) throw new Parada('No se pudo iniciar sesión (usuario o clave incorrectos).', 2);
  // Rol superadmin: lo exige el servidor (403 si no lo es).
  const chk = await api('GET', '/api/mikrotik/instalacion/estado');
  if (chk.status === 401) { TOKEN = null; throw new Parada('El servidor no aceptó la sesión (401).', 2); }
  if (chk.status === 403) { TOKEN = null; throw new Parada('Esta cuenta no es superadmin: no se continúa.', 2); }
  ok('sesión iniciada');
}
async function estado() {
  const r = await api('GET', '/api/mikrotik/instalacion/estado');
  if (r.status === 404) throw new Parada('El backend publicado NO tiene todavía el módulo de instalación (Etapa 3 pendiente).');
  if (r.status !== 200) throw new Parada('No se pudo leer el estado (' + r.status + ').');
  return r.data;
}
async function diagnostico(esperaMs = 4 * 60_000) {
  const t = await api('POST', '/api/mikrotik/audit-trigger');
  if (t.status !== 200) throw new Parada('No se pudo pedir el diagnóstico (' + t.status + ').');
  const limite = Date.now() + esperaMs;
  while (Date.now() < limite) {
    await sleep(POLL_MS);
    const r = await api('GET', '/api/mikrotik/audit-report');
    if (r.status === 200 && r.data && r.data.done && r.data.report) return r.data.report;
    if (r.data && r.data.status === 'timeout') break;
  }
  throw new Parada('El router no devolvió el diagnóstico a tiempo: estado real INCIERTO. No se avanza.');
}

// ── Reglas de seguridad por etapa (condiciones sobre el diagnóstico de solo lectura) ─────
const REGLAS = {
  sync: [['SYNC_SCHED', (v) => v === 1, 'el programador del SYNC debe estar activo'], ['SYNC_POL_WRITE', (v) => v === 1, 'el script SYNC debe poder escribir (policy write)'], ['SYNC_POL_TEST', (v) => v === 1, 'el script SYNC debe tener policy test']],
  pago: [['FASTTRACK_ACTIVO', (v) => v === 0, 'FastTrack debe estar apagado (si no, el filtro no ve el tráfico)'], ['IPV6_BRIDGE', (v) => v === 0, 'no debe haber IPv6 global en el hotspot'], ['WG_PORTAL', (v) => v >= 2, 'el portal debe estar en el Walled Garden (haga antes la Etapa 5)']],
  canalbListo: [['CB_INSTALADO', (v) => v === 1, 'Canal B instalado'], ['CB_RESPALDO_OK', (v) => v === 1, 'respaldo del SYNC sin token y con políticas'], ['CB_TOKEN_COINCIDE', (v) => v === 1, 'el token local coincide con el del script SYNC']],
  canalbActivo: [['CB_SCHED_ACTIVO', (v) => v === 1, 'Canal B habilitado']],
};
function evaluar(rep, grupo) { return REGLAS[grupo].map(([k, f, txt]) => ({ k, v: rep[k], ok: f(rep[k]), txt })); }
function mostrar(res) { for (const x of res) (x.ok ? ok : bad)(`${x.k}=${x.v}  ${x.txt}`); return res.every((x) => x.ok); }
function exigir(rep, grupos, que) {
  let todo = true; for (const g of grupos) todo = mostrar(evaluar(rep, g)) && todo;
  if (!todo) throw new Parada(`Condiciones de seguridad no cumplidas para ${que}: no se hace ningún cambio.`);
}

// ── Utilidades de espera ─────────────────────────────────────────────────────────────────
async function esperar(consulta, cumple, descripcion, ms = ACK_WAIT_MS) {
  const limite = Date.now() + ms; let ult = null;
  while (Date.now() < limite) { ult = await consulta(); if (cumple(ult)) return ult; await sleep(POLL_MS); }
  return { __timeout: true, ult };
}

// ── Etapas ───────────────────────────────────────────────────────────────────────────────
const AYUDA = `
ASISTENTE ROYOTA — ayuda
  preflight                Etapa 1: solo lectura. Salud, interruptores, estados, respaldos locales y diagnóstico del router.
  estado                   Estados de los módulos y último diagnóstico guardado (sin pedir uno nuevo).
  diagnostico              Pide un diagnóstico de solo lectura al router y lo muestra.
  etapa <n>                Muestra qué haría la etapa n (SIMULACIÓN: no cambia nada). n = 2,3,4,5,6,7
  etapa <n> --ejecutar     Ejecuta la etapa n con confirmación escrita, puntos de parada y verificación independiente.
  revertir <4|5|canalb> --ejecutar   Arma la reversión de esa pieza (también con confirmación escrita).
  firmar <accion> [--arg X] [--id N]  Firma una orden del Canal B (secreto en ROYOTA_CB_SECRET); escribe cmd.rsc para publicar.
ORDEN RECOMENDADO: 1 → 3 → 2 → 5 → 4 → 6 → 7   (la 3 va antes de la 2: el Canal B solo se instala si el backend nuevo está publicado;
la 5 antes de la 4 si el diagnóstico muestra WG_PORTAL < 2).
`;

async function preflight() {
  log('\n== ETAPA 1 · Preflight (solo lectura) ==');
  const h = await api('GET', '/api/health', undefined, { auth: false });
  (h.status === 200 ? ok : bad)('Render /api/health → ' + h.status);
  const w = await api('GET', '/api/payments/wompi/config', undefined, { auth: false });
  (w.status === 200 && w.data && w.data.enabled ? ok : bad)('Wompi → ' + (w.data ? `enabled=${w.data.enabled} modo=${w.data.mode}` : w.status));
  // Respaldos locales (solo existencia/antigüedad; el descifrado lo hace restaurar-respaldo.cjs --simular en el repo)
  const bk = path.join(os.homedir(), '.royota-backups');
  try {
    const f = fs.readdirSync(bk).filter((n) => n.endsWith('.enc')).map((n) => ({ n, t: fs.statSync(path.join(bk, n)).mtimeMs, s: fs.statSync(path.join(bk, n)).size })).sort((a, b) => b.t - a.t);
    if (f.length) { const horas = (Date.now() - f[0].t) / 3600000; (horas < 36 && f[0].s > 1000 ? ok : bad)(`último respaldo ${f[0].n} (${Math.round(horas)} h, ${Math.round(f[0].s / 1024)} KB)`); } else bad('no hay respaldos .enc en ' + bk);
  } catch (_) { bad('no se pudo leer ' + bk); }
  await login();
  const e = await estado();
  info('Interruptores: ' + JSON.stringify(e.interruptores));
  info('Acceso de pago: ' + JSON.stringify(e.pagoWifi) + ' | Etapa 5: ' + e.etapa5.state + ' | Canal B: ' + e.canalB.state);
  const rep = await diagnostico();
  mostrar(evaluar(rep, 'sync'));
  info(`Fichas: total=${rep.FICHAS_TOTAL} con_uso(literal)=${rep.FICHAS_CON_USO} con_uso(num)=${rep.FICHAS_CON_USO_NUM} con_bytes=${rep.FICHAS_CON_BYTES} con_ACT=${rep.FICHAS_CON_ACT}`);
  info(`Sesiones: ficha=${rep.SESIONES_FICHA} cortesía/pago=${rep.SESIONES_CORTESIA} sin_usuario=${rep.SESIONES_SIN_USUARIO} (el uptime de una ficha solo se acumula al CERRAR la sesión)`);
  info(`Router: NTP=${rep.NTP_ACTIVO} mac-cookie=${rep.HOTSPOT_MAC_COOKIE} E5_SCORE=${rep.E5_SCORE}/6 FastTrack=${rep.FASTTRACK_ACTIVO} IPv6=${rep.IPV6_BRIDGE} WG_amplios=${rep.WG_AMPLIOS} WG_portal=${rep.WG_PORTAL}`);
  info(`SYNC: TLS_inseguro=${rep.SYNC_TLS_INSEGURO} token_en_URL=${rep.SYNC_TOKEN_EN_URL} | Canal B: instalado=${rep.CB_INSTALADO} activo=${rep.CB_SCHED_ACTIVO} estado=${rep.CB_ESTADO}`);
  log('\nPreflight terminado: no se cambió nada.');
}

async function etapa(n) {
  const planes = {
    2: 'Instala el Canal B por Cloud SYNC (DESHABILITADO), lo verifica con el diagnóstico, y solo tras una 2.ª confirmación lo habilita y prueba "informar".',
    3: 'Comprueba que el backend nuevo esté publicado (la publicación la hace el propietario con git push; este asistente NO publica).',
    4: 'Instala el filtro de pago (cortesía) con el interruptor armado, espera "ready" del router y lo verifica con el diagnóstico.',
    5: 'Aplica las correcciones de hotspot/perfiles/NTP/medianoche/Walled Garden; si se pierde el ACK, decide con el diagnóstico independiente.',
    6: 'Verifica TLS validado, token fuera de la URL y respaldo sin credenciales revocadas (guiado; la rotación real sigue ROTACION_CREDENCIALES.md).',
    7: 'Comprobaciones finales: compara el diagnóstico con los valores esperados.',
  };
  if (!planes[n]) throw new Parada('Etapa desconocida. Use 2–7.', 2);
  log(`\n== ETAPA ${n} ${EXEC ? '(EJECUCIÓN)' : '(SIMULACIÓN: no cambia nada)'} ==\n  ${planes[n]}`);
  if (!EXEC) { log('  Para ejecutarla de verdad añada --ejecutar (pedirá confirmación escrita).'); return; }
  await login();
  if (n === 3) return etapa3();
  const e = await estado();
  const rep = await diagnostico();
  if (n === 2) return etapa2(e, rep);
  if (n === 4) return etapa4(e, rep);
  if (n === 5) return etapa5(e, rep);
  if (n === 6) return etapa6(rep);
  if (n === 7) return etapa7(rep);
}

async function etapa3() {
  const r = await api('GET', '/api/mikrotik/instalacion/estado');
  if (r.status === 200) { ok('el backend publicado ya incluye el módulo de instalación (interruptores: ' + JSON.stringify(r.data.interruptores) + ')'); const on = Object.entries(r.data.interruptores).filter(([, v]) => v); (on.length ? bad : ok)('interruptores ENABLE_* ' + (on.length ? 'ENCENDIDOS: ' + on.map(([k]) => k).join(',') + ' (deben estar apagados al publicar)' : 'todos apagados')); return; }
  throw new Parada('El backend publicado aún NO tiene el módulo (HTTP ' + r.status + '). El propietario debe: 1) hacer `git push origin <rama-candidata>:main` tras revisar; 2) esperar el despliegue de Render; 3) repetir esta etapa.');
}

async function etapa2(e, rep) {
  if (!e.interruptores.ENABLE_CANALB_INSTALL) throw new Parada('Active ENABLE_CANALB_INSTALL=true en Render (Environment) y espere el reinicio; luego repita.');
  exigir(rep, ['sync'], 'instalar el Canal B');
  info('El secreto del Canal B se genera AHORA en este equipo y se guarda en ' + path.join(DIR, 'canal-b.secreto') + ' (solo usted debe tenerlo).');
  const aceptaTls = rep.SYNC_TLS_INSEGURO !== 0;
  if (aceptaTls) { bad('El SYNC del router aún NO valida TLS: el secreto viajaría sin certificado validado.'); await confirmar('ACEPTO EL RIESGO TLS'); }
  await confirmar('CONFIRMO ETAPA 2 INSTALAR');
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const archivo = path.join(DIR, 'canal-b.secreto');
  const secreto = fs.existsSync(archivo) ? fs.readFileSync(archivo, 'utf8').trim() : crypto.randomBytes(32).toString('hex');
  if (!fs.existsSync(archivo)) fs.writeFileSync(archivo, secreto + '\n', { mode: 0o600 });
  const a = await api('POST', '/api/mikrotik/canal-b/arm', { secret: secreto, acepto_riesgo_tls: aceptaTls });
  if (a.status !== 200) throw new Parada('El backend rechazó armar el Canal B: ' + JSON.stringify(a.data));
  ok('Canal B armado; esperando confirmación del router…');
  const fin = await esperar(() => api('GET', '/api/mikrotik/canal-b/status').then((r) => r.data), (s) => ['ok', 'failed'].includes(s.state), 'ACK');
  let rep2;
  if (fin.__timeout || fin.state !== 'ok') {
    bad('No llegó el ACK "ok" del Canal B (estado: ' + (fin.state || 'sin ACK') + '). Se consulta el router de forma independiente…');
    rep2 = await diagnostico();
  } else rep2 = await diagnostico();
  const bien = mostrar(evaluar(rep2, 'canalbListo')) && rep2.CB_SCHED_ACTIVO === 0;
  if (!bien) throw new Parada('La lectura independiente NO confirma el Canal B correcto. No se habilita. Revise los indicadores; puede reintentar la etapa (es idempotente) o revertir con "revertir canalb".');
  ok('Canal B instalado y verificado, aún DESHABILITADO.');
  await confirmar('CONFIRMO ETAPA 2 HABILITAR');
  const h = await api('POST', '/api/mikrotik/canal-b/enable'); if (h.status !== 200) throw new Parada('No se pudo armar la habilitación: ' + JSON.stringify(h.data));
  const fin2 = await esperar(() => api('GET', '/api/mikrotik/canal-b/status').then((r) => r.data), (s) => s.state === 'enabled', 'ACK habilitación');
  const rep3 = await diagnostico();
  if (!mostrar(evaluar(rep3, 'canalbActivo'))) throw new Parada('Canal B no figura habilitado' + (fin2.__timeout ? ' (sin ACK)' : '') + '. Estado incierto: no se avanza.');
  log('\nETAPA 2 COMPLETA. Siguiente paso manual: ' + 'node royota-asistente.cjs firmar informar' + ' → publicar docs/recovery/cmd.rsc y comprobar CB_ESTADO=3 en el diagnóstico.');
}

async function etapa4(e, rep) {
  if (!e.interruptores.ENABLE_PAYMENT_ACCESS_INSTALL) throw new Parada('Active ENABLE_PAYMENT_ACCESS_INSTALL=true en Render y espere el reinicio; luego repita.');
  exigir(rep, ['sync', 'pago', 'canalbListo', 'canalbActivo'], 'instalar el filtro de pago (se exige el Canal B activo como reversión de emergencia)');
  await confirmar('CONFIRMO ETAPA 4 FILTRO DE PAGO');
  const a = await api('POST', '/api/mikrotik/payment-access/arm'); if (a.status !== 200) throw new Parada('No se pudo armar: ' + JSON.stringify(a.data));
  ok('filtro de pago armado; esperando "ready" del router…');
  const fin = await esperar(() => estado().then((x) => x.pagoWifi), (s) => s.ready || ['fasttrack', 'ipv6'].includes(s.state), 'ready');
  if (fin.__timeout) throw new Parada('El router no confirmó el filtro a tiempo: estado INCIERTO. No se repite ni se revierte solo; ejecute "diagnostico" y decida (revertir 4 --ejecutar).');
  if (!fin.ready) { bad('El router rechazó la instalación por seguridad: ' + fin.state); throw new Parada('Instalación detenida por condición de seguridad del router (' + fin.state + '). Nada se aplicó.'); }
  const rep2 = await diagnostico();
  if (rep2.PAGO_FILTRO !== 1) throw new Parada('El router dice "ready" pero el diagnóstico independiente no ve el filtro (PAGO_FILTRO=' + rep2.PAGO_FILTRO + '). Revierta: revertir 4 --ejecutar.');
  ok('filtro de pago confirmado por el router Y por el diagnóstico independiente.');
  log('\nETAPA 4 COMPLETA. Falta la prueba con un teléfono real (portal → pagar → volver) antes de dar la cortesía por buena.');
}

async function etapa5(e, rep) {
  if (!e.interruptores.ENABLE_ETAPA5_INSTALL) throw new Parada('Active ENABLE_ETAPA5_INSTALL=true en Render y espere el reinicio; luego repita.');
  exigir(rep, ['sync', 'canalbListo'], 'aplicar la Etapa 5');
  info(`Antes: NTP=${rep.NTP_ACTIVO} mac-cookie=${rep.HOTSPOT_MAC_COOKIE} E5_SCORE=${rep.E5_SCORE}/6`);
  if (rep.E5_COMPLETA === 1) { ok('La Etapa 5 ya está aplicada (E5_COMPLETA=1). No se repite.'); return; }
  await confirmar('CONFIRMO ETAPA 5 CORRECCIONES');
  const a = await api('POST', '/api/mikrotik/etapa5/arm'); if (a.status !== 200) throw new Parada('No se pudo armar: ' + JSON.stringify(a.data));
  ok('Etapa 5 armada; esperando el ACK del router…');
  const fin = await esperar(() => api('GET', '/api/mikrotik/etapa5/status').then((r) => r.data), (s) => ['ok', 'failed'].includes(s.state));
  const rep2 = await diagnostico();     // SIEMPRE se confirma con la lectura independiente, haya o no ACK
  const completa = rep2.E5_COMPLETA === 1, undo = rep2.ETAPA5_UNDO === 1, score = rep2.E5_SCORE;
  info(`Lectura independiente: E5_COMPLETA=${rep2.E5_COMPLETA} E5_SCORE=${score}/6 ETAPA5_UNDO=${rep2.ETAPA5_UNDO}  (ACK: ${fin.__timeout ? 'perdido' : fin.state})`);
  if (completa && undo) { ok(fin.__timeout ? 'Aplicada: el ACK se perdió pero el router está correcto. NO se repite.' : 'Aplicada y confirmada.'); return; }
  if (!completa && !undo && score <= 1) throw new Parada('NO aplicada (nada cambió y no hay reversión guardada). Puede repetir la etapa con seguridad.');
  throw new Parada('Aplicación PARCIAL o incierta (E5_SCORE=' + score + ', reversión=' + rep2.ETAPA5_UNDO + '). No se repite ni se revierte solo. Decida: repetir la etapa (idempotente) o "revertir 5 --ejecutar".');
}

async function etapa6(rep) {
  const r = [['SYNC_TLS_INSEGURO', rep.SYNC_TLS_INSEGURO === 0, 'el SYNC valida el certificado TLS'], ['SYNC_TOKEN_EN_URL', rep.SYNC_TOKEN_EN_URL === 0, 'el token ya no viaja en la URL'], ['NTP_ACTIVO', rep.NTP_ACTIVO === 1, 'reloj sincronizado (necesario para validar TLS)'], ['CB_TOKEN_COINCIDE', rep.CB_TOKEN_COINCIDE === 1, 'el token guardado para el Canal B coincide con el del script SYNC'], ['CB_RESPALDO_OK', rep.CB_RESPALDO_OK === 1, 'el respaldo del SYNC no depende de un token revocado']];
  for (const [k, c, t] of r) (c ? ok : bad)(`${k}=${rep[k]}  ${t}`);
  info('La migración TLS y la rotación del token siguen ROTACION_CREDENCIALES.md (con Canal B activo). Tras rotar: firme "fijar-token" y "refrescar-respaldo" con este asistente.');
  if (!r.every(([, c]) => c)) throw new Parada('Etapa 6 pendiente: hay condiciones sin cumplir (arriba).');
  ok('Etapa 6 verificada.');
}

async function etapa7(rep) {
  const esperado = { E5_COMPLETA: 1, NTP_ACTIVO: 1, HOTSPOT_MAC_COOKIE: 1, WG_AMPLIOS: 0, WG_PORTAL: (v) => v >= 2, PAGO_FILTRO: 1, CB_INSTALADO: 1, CB_SCHED_ACTIVO: 1, CB_RESPALDO_OK: 1, CB_TOKEN_COINCIDE: 1, SYNC_TLS_INSEGURO: 0, SYNC_TOKEN_EN_URL: 0, P1_ON_LOGIN_OK: 1, P2_ON_LOGIN_OK: 1, P3_ON_LOGIN_OK: 1, P4_ON_LOGIN_OK: 1, P5_ON_LOGIN_OK: 1, P6_ON_LOGIN_OK: 1 };
  let todo = true;
  for (const [k, ex] of Object.entries(esperado)) { const c = typeof ex === 'function' ? ex(rep[k]) : rep[k] === ex; (c ? ok : bad)(`${k}=${rep[k]}`); todo = todo && c; }
  if (!todo) throw new Parada('Comprobaciones finales NO superadas (arriba).');
  log('\nTODAS LAS COMPROBACIONES FINALES SUPERADAS.');
}

async function revertir(que) {
  if (!['4', '5', 'canalb'].includes(que)) throw new Parada('Use: revertir 4 | 5 | canalb', 2);
  log(`\n== REVERTIR ${que} ${EXEC ? '' : '(SIMULACIÓN)'} ==`);
  if (!EXEC) { log('  Añada --ejecutar para armar la reversión (pide confirmación escrita).'); return; }
  await login(); await confirmar('CONFIRMO REVERTIR ' + que.toUpperCase());
  const ruta = { 4: '/api/mikrotik/payment-access/rollback', 5: '/api/mikrotik/etapa5/undo', canalb: '/api/mikrotik/canal-b/remove' }[que];
  const r = await api('POST', ruta); if (r.status !== 200) throw new Parada('No se pudo armar la reversión: ' + JSON.stringify(r.data));
  ok('reversión armada; se aplica en los próximos ciclos de SYNC. Verifique con "diagnostico".');
}

function firmar(accion) {
  const secreto = process.env.ROYOTA_CB_SECRET || (fs.existsSync(path.join(DIR, 'canal-b.secreto')) ? fs.readFileSync(path.join(DIR, 'canal-b.secreto'), 'utf8').trim() : '');
  if (secreto.length < 32) throw new Parada('Falta el secreto del Canal B (ROYOTA_CB_SECRET o ' + path.join(DIR, 'canal-b.secreto') + ').', 2);
  const ACC = ['informar', 'reparar-sync', 'reiniciar-script-sync', 'refrescar-respaldo', 'revertir-etapa5', 'revertir-pago', 'fijar-token'];
  if (!ACC.includes(accion)) throw new Parada('Acciones permitidas: ' + ACC.join(', '), 2);
  const id = flag('id') || String(Math.floor(Date.now() / 1000)), arg = flag('arg') || '';
  if (!/^[1-9]\d{0,15}$/.test(id)) throw new Parada('--id inválido', 2);
  if (accion === 'fijar-token' ? !/^[A-Za-z0-9._~+/=-]{8,256}$/.test(arg) : arg) throw new Parada('--arg inválido para ' + accion, 2);
  const sig = crypto.createHash('sha512').update(`${secreto}|${id}|${accion}|${arg}|${secreto}`).digest('hex');
  const linea = `# ROYOTA-RECOVERY id=${id} acc=${accion} sig=${sig}${arg ? ' arg=' + arg : ''}\n`;
  const out = flag('out') || path.join(DIR, 'cmd.rsc'); fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, linea);
  ok('orden firmada en ' + out + ' — copie ese archivo a docs/recovery/cmd.rsc y publique (el asistente NO publica).');
}

(async () => {
  try {
    if (cmd === 'ayuda' || cmd === '--help' || cmd === '-h') return console.log(AYUDA);
    if (cmd === 'preflight') return await preflight();
    if (cmd === 'estado') { await login(); const e = await estado(); return console.log(JSON.stringify(e, null, 2)); }
    if (cmd === 'diagnostico') { await login(); const r = await diagnostico(); return console.log(JSON.stringify(r, null, 2)); }
    if (cmd === 'etapa') return await etapa(Number(args[1]));
    if (cmd === 'revertir') return await revertir(args[1]);
    if (cmd === 'firmar') return firmar(args[1]);
    console.log(AYUDA); process.exitCode = 2;
  } catch (e) {
    if (e instanceof Parada) { log('\n  ✋ PARADA: ' + e.message); process.exitCode = e.code; } else { log('\n  ERROR inesperado: ' + e.message); process.exitCode = 1; }
  }
})();
