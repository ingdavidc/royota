'use strict';
/**
 * Pruebas del asistente local contra un servidor SIMULADO (ningún servicio real). Verifica: desarmado por defecto, confirmación
 * escrita, paradas por condición de seguridad, ACK perdido resuelto con lectura independiente, parcial/incierto => no avanza,
 * sin credenciales incorporadas. Ejecutar: node scripts/test-asistente.cjs
 */
const assert = require('node:assert/strict'), http = require('node:http'), fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { spawnSync, spawn } = require('node:child_process');
const WIZ = path.join(process.cwd(), 'scripts/asistente/royota-asistente.cjs');
const BASE_DIAG = { FICHAS_TOTAL: 463, FICHAS_CON_USO: 0, FICHAS_CON_USO_NUM: 0, FICHAS_CON_BYTES: 0, FICHAS_CON_ACT: 0, SESIONES_FICHA: 0, SESIONES_CORTESIA: 0, SESIONES_SIN_USUARIO: 0, SYNC_SCHED: 1, SYNC_POL_WRITE: 1, SYNC_POL_TEST: 1, SYNC_TLS_INSEGURO: 0, SYNC_TOKEN_EN_URL: 0, NTP_ACTIVO: 0, HOTSPOT_MAC_COOKIE: 0, E5_SCORE: 1, E5_COMPLETA: 0, ETAPA5_UNDO: 0, FASTTRACK_ACTIVO: 0, IPV6_BRIDGE: 0, WG_AMPLIOS: 6, WG_PORTAL: 2, PAGO_FILTRO: 0, CB_INSTALADO: 1, CB_SCHED_ACTIVO: 1, CB_RESPALDO_OK: 1, CB_TOKEN_COINCIDE: 1, CB_ESTADO: 0 };
let st; const reset = (over = {}) => { st = { posts: [], diag: { ...BASE_DIAG, ...(over.diag || {}) }, flags: { ENABLE_PAYMENT_ACCESS_INSTALL: true, ENABLE_ETAPA5_INSTALL: true, ENABLE_CANALB_INSTALL: true, ...(over.flags || {}) }, e5: { state: 'pending' }, pago: { ready: false, state: 'pending' }, ...over.rest }; };
const srv = http.createServer((q, r) => {
  let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => {
    const send = (c, o) => { r.writeHead(c, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(o)); };
    const u = q.url; if (q.method === 'POST') st.posts.push(u);
    if (u === '/api/health') return send(200, { status: 'ok' });
    if (u === '/api/payments/wompi/config') return send(200, { enabled: true, mode: 'production' });
    if (u === '/api/auth/login') return send(200, { token: 'T' });
    if (u === '/api/mikrotik/instalacion/estado') return send(200, { interruptores: st.flags, pagoWifi: st.pago, etapa5: st.e5, canalB: { state: 'ok' } });
    if (u === '/api/mikrotik/audit-trigger') return send(200, { ok: true });
    if (u === '/api/mikrotik/audit-report') return send(200, { done: true, report: st.diag });
    if (u === '/api/mikrotik/etapa5/arm') { if (st.onE5Arm) st.onE5Arm(); return send(200, { ok: true }); }
    if (u === '/api/mikrotik/etapa5/status') return send(200, st.e5);
    if (u === '/api/mikrotik/payment-access/arm') { if (st.onPagoArm) st.onPagoArm(); return send(200, { ok: true }); }
    send(404, {});
  });
});
function run(argv, input = '') { // asíncrono: el servidor simulado vive en este mismo proceso
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [WIZ, ...argv], { env: { ...process.env, ROYOTA_URL: `http://127.0.0.1:${srv.address().port}`, ROYOTA_USUARIO: 'u', ROYOTA_CLAVE: 'c', ROYOTA_POLL_MS: '40', ROYOTA_ESPERA_ACK_MS: '600', USERPROFILE: TMP, HOME: TMP } });
    let out = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
    const t = setTimeout(() => c.kill(), 60000); c.on('close', (code) => { clearTimeout(t); resolve({ code, out }); });
    c.stdin.on('error', () => {}); c.stdin.end(input);
  });
}
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'asis-'));
const armPosts = () => st.posts.filter((p) => /\/(arm|enable|remove|rollback|undo)$/.test(p));
let n = 0; const ok = (m) => console.log('OK', ++n + '.', m);
srv.listen(0, '127.0.0.1', async () => {
  try {
    // 1) Desarmado por defecto
    reset(); let r = await run(['etapa', '4']); assert.equal(r.code, 0); assert.match(r.out, /SIMULACI/); assert.equal(st.posts.length, 0); ok('sin --ejecutar no llama a nada (simulación)');
    r = await run(['etapa', '5']); assert.equal(st.posts.length, 0); ok('etapa 5 sin --ejecutar tampoco');
    // 2) Confirmación incorrecta o ausente
    reset(); r = await run(['etapa', '4', '--ejecutar'], 'si\n'); assert.equal(r.code, 2); assert.equal(armPosts().length, 0); ok('confirmación incorrecta: no arma nada');
    reset(); r = await run(['etapa', '4', '--ejecutar'], ''); assert.notEqual(r.code, 0); assert.equal(armPosts().length, 0); ok('sin confirmación (entrada vacía): no arma nada');
    // 3) Condición de seguridad incumplida (FastTrack)
    reset({ diag: { FASTTRACK_ACTIVO: 1 } }); r = await run(['etapa', '4', '--ejecutar'], 'CONFIRMO ETAPA 4 FILTRO DE PAGO\n'); assert.equal(r.code, 3); assert.equal(armPosts().length, 0); assert.match(r.out, /FASTTRACK_ACTIVO=1/); ok('FastTrack activo: se detiene antes de armar');
    reset({ diag: { CB_SCHED_ACTIVO: 0 } }); r = await run(['etapa', '4', '--ejecutar'], 'CONFIRMO ETAPA 4 FILTRO DE PAGO\n'); assert.equal(r.code, 3); assert.equal(armPosts().length, 0); ok('sin Canal B activo no se instala el filtro');
    reset({ flags: { ENABLE_PAYMENT_ACCESS_INSTALL: false } }); r = await run(['etapa', '4', '--ejecutar'], ''); assert.equal(r.code, 3); assert.equal(armPosts().length, 0); assert.match(r.out, /ENABLE_PAYMENT_ACCESS_INSTALL/); ok('interruptor del servidor apagado: se detiene y lo indica');
    // 4) Etapa 4 feliz: ready + diagnóstico independiente
    reset(); st.onPagoArm = () => { st.pago = { ready: true, state: 'ready' }; st.diag.PAGO_FILTRO = 1; };
    r = await run(['etapa', '4', '--ejecutar'], 'CONFIRMO ETAPA 4 FILTRO DE PAGO\n'); assert.equal(r.code, 0, r.out); assert.equal(armPosts().length, 1); ok('etapa 4: ready + PAGO_FILTRO=1 confirmados por vía independiente');
    reset(); st.onPagoArm = () => { st.pago = { ready: true, state: 'ready' }; };
    r = await run(['etapa', '4', '--ejecutar'], 'CONFIRMO ETAPA 4 FILTRO DE PAGO\n'); assert.equal(r.code, 3); assert.match(r.out, /no ve el filtro/); ok('"ready" sin respaldo del diagnóstico independiente: se detiene y pide revertir');
    reset(); r = await run(['etapa', '4', '--ejecutar'], 'CONFIRMO ETAPA 4 FILTRO DE PAGO\n'); assert.equal(r.code, 3); assert.match(r.out, /INCIERTO/); assert.equal(armPosts().length, 1); ok('sin ACK del filtro: estado incierto, NO repite ni revierte solo');
    // 5) Etapa 5: ACK perdido
    reset(); st.onE5Arm = () => { st.diag.E5_COMPLETA = 1; st.diag.E5_SCORE = 6; st.diag.ETAPA5_UNDO = 1; };
    r = await run(['etapa', '5', '--ejecutar'], 'CONFIRMO ETAPA 5 CORRECCIONES\n'); assert.equal(r.code, 0, r.out); assert.match(r.out, /ACK se perdi/); assert.equal(armPosts().length, 1); ok('etapa 5, ACK perdido + lectura independiente completa: aplicada, NO se repite');
    reset(); st.onE5Arm = () => { st.diag.E5_SCORE = 3; st.diag.ETAPA5_UNDO = 1; };
    r = await run(['etapa', '5', '--ejecutar'], 'CONFIRMO ETAPA 5 CORRECCIONES\n'); assert.equal(r.code, 3); assert.match(r.out, /PARCIAL/); assert.equal(armPosts().length, 1); ok('etapa 5 parcial: se detiene (no repite ni revierte solo)');
    reset(); r = await run(['etapa', '5', '--ejecutar'], 'CONFIRMO ETAPA 5 CORRECCIONES\n'); assert.equal(r.code, 3); assert.match(r.out, /NO aplicada/); ok('etapa 5, ACK perdido y nada cambió: "NO aplicada", repetir es seguro');
    reset({ diag: { E5_COMPLETA: 1, E5_SCORE: 6 } }); r = await run(['etapa', '5', '--ejecutar'], ''); assert.equal(r.code, 0); assert.equal(armPosts().length, 0); ok('etapa 5 ya aplicada: no hace nada');
    // 6) Preflight: solo lectura
    reset(); r = await run(['preflight']); assert.equal(r.code, 0, r.out); assert.equal(armPosts().length, 0); assert.match(r.out, /Preflight terminado: no se cambió nada/); assert.match(r.out, /Sesiones: ficha=/); ok('preflight: solo lectura (únicamente pide el diagnóstico)');
    // 7) Firmar una orden (offline) y rechazar acciones fuera de lista
    const sec = 'a'.repeat(64); const out = path.join(TMP, 'cmd.rsc');
    let rr = spawnSync(process.execPath, [WIZ, 'firmar', 'informar', '--out', out], { encoding: 'utf8', env: { ...process.env, ROYOTA_CB_SECRET: sec } }); assert.equal(rr.status, 0);
    assert.match(fs.readFileSync(out, 'utf8'), /^# ROYOTA-RECOVERY id=\d+ acc=informar sig=[0-9a-f]{128}\n$/);
    rr = spawnSync(process.execPath, [WIZ, 'firmar', 'borrar-todo', '--out', out], { encoding: 'utf8', env: { ...process.env, ROYOTA_CB_SECRET: sec } }); assert.equal(rr.status, 2); ok('firmar: línea válida; acción fuera de lista rechazada');
    // la firma coincide con la que verifica el backend/router
    const cb = require(path.join(process.cwd(), 'src/services/mikrotik-canalb'));
    const m = /id=(\d+) acc=informar sig=([0-9a-f]+)/.exec(fs.readFileSync(out, 'utf8')); void m;
    rr = spawnSync(process.execPath, [WIZ, 'firmar', 'fijar-token', '--arg', 'NUEVOTOKEN12345', '--id', '555', '--out', out], { encoding: 'utf8', env: { ...process.env, ROYOTA_CB_SECRET: sec } });
    assert.equal(fs.readFileSync(out, 'utf8'), cb.orderLine(sec, 555, 'fijar-token', 'NUEVOTOKEN12345')); ok('la firma del asistente es idéntica a la que verifica el router (con argumento)');
    // 8) Sin credenciales incorporadas
    const src = fs.readFileSync(WIZ, 'utf8');
    assert.ok(!/(pub_prod_|prv_prod_|AIza|eyJ[A-Za-z0-9_-]{20,}|-----BEGIN)/.test(src) && !/password\s*[:=]\s*['"][^'"]{4,}/i.test(src), 'sin credenciales'); ok('el asistente no contiene credenciales incorporadas');
    console.log(`\nOK test-asistente (${n} comprobaciones)`); srv.close(); process.exit(0);
  } catch (e) { console.error('FALLO:', e.message); srv.close(); process.exit(1); }
});
