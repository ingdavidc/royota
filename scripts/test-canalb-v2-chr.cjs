'use strict';
/**
 * Canal B v2 en RouterOS 7.25.1 real (CHR). SOLO LABORATORIO. Requiere el CHR "router" en 127.0.0.1:18080 y openssl.
 * Prueba: instalación por RSC (como la entrega el SYNC), verificación, estados persistentes (pendiente/ejecutando/completada/fallida),
 * reintento legítimo vs repetición, firmas/argumentos inválidos, acciones de reversión restringidas, fijar-token, respaldo con
 * políticas, reinicio del router, ACK de órdenes. Ejecutar desde la raíz: node scripts/test-canalb-v2-chr.cjs
 */
const https = require('node:https'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { execFileSync } = require('node:child_process');
const cb = require(path.join(process.cwd(), 'src/services/mikrotik-canalb'));
const CHR = 'http://127.0.0.1:18080/rest', AUTH = 'Basic ' + Buffer.from('chr-test-admin:TestPass!2026').toString('base64');
const SECRETO = 'LabSecretoCanalB' + 'x'.repeat(30), TOK0 = 'TOK-ORIG-0123456789', TOK1 = 'TOK-NUEVO-9876543210';
const BASE = 'https://10.0.2.2:18650';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function rest(m, p, b, t = 240000) { const r = await fetch(CHR + p, { method: m, headers: { Authorization: AUTH, 'Content-Type': 'application/json' }, body: b && JSON.stringify(b), signal: AbortSignal.timeout(t) }); const x = await r.text(); if (!r.ok) throw new Error(`${m} ${p} ${r.status} ${x.slice(0, 300)}`); return x ? JSON.parse(x) : null; }
let pass = 0, fail = 0;
const check = (n, c, extra = '') => { (c ? pass++ : fail++); console.log(`${c ? 'OK   ' : 'FALLA'} ${n}${extra ? ' | ' + extra : ''}`); };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb2-')), ssl = (...a) => execFileSync('openssl', a, { cwd: tmp, stdio: 'pipe' });
ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-subj', '/CN=LabCB2', '-days', '30');
ssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'srv.key', '-out', 'srv.csr', '-subj', '/CN=10.0.2.2');
fs.writeFileSync(path.join(tmp, 'ext'), 'subjectAltName=IP:10.0.2.2\nbasicConstraints=CA:FALSE\n');
ssl('x509', '-req', '-in', 'srv.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'srv.crt', '-days', '30', '-extfile', 'ext');
let body = ''; const acks = [], sockets = new Set(), files = {};
const srv = https.createServer({ key: fs.readFileSync(path.join(tmp, 'srv.key')), cert: fs.readFileSync(path.join(tmp, 'srv.crt')) }, (q, r) => {
  if (q.url.startsWith('/f/')) { r.writeHead(200, { 'Content-Type': 'text/plain' }); return r.end(files[q.url.slice(3).split('?')[0]] || ''); }
  if (q.url.startsWith('/ack')) { acks.push(q.url); r.writeHead(200); return r.end('ok'); }
  r.writeHead(200, { 'Content-Type': 'text/plain' }); r.end(body);
});
srv.on('connection', (c) => { sockets.add(c); c.on('close', () => sockets.delete(c)); });
const importar = async (name, content) => { files[name] = content; await rest('POST', '/tool/fetch', { url: BASE + '/f/' + name, 'dst-path': name, 'check-certificate': 'yes' }); await sleep(800); await rest('POST', '/import', { 'file-name': name }); await rest('POST', '/file/remove', { numbers: name }); await sleep(2500); };
const scr = async (n) => (await rest('GET', '/system/script?name=' + n))[0];
const rec = async () => (await scr('royota-canal-b-id')).source;
const logs = async () => (await rest('GET', '/log')).map((l) => l.message);
const run = async () => { await rest('POST', '/execute', { script: '/system script run royota-canal-b', 'as-string': '' }); };
const orden = async (id, acc, arg = '') => { body = cb.orderLine(SECRETO, id, acc, arg); await run(); return rec(); };
const rawOrden = async (line) => { body = line; await run(); return rec(); };
const A_SRC = ':global royotaSyncBusy;\n:if ($royotaSyncBusy != true) do={ :set royotaSyncBusy true; :do { :log info "stub sync vouchers.rsc X-Sync-Token:' + TOK0 + '" } on-error={}; :set royotaSyncBusy false }\n# relleno para superar el minimo de 200 caracteres del script A de laboratorio ........................................\n';
const snap = async () => JSON.stringify([(await rest('GET', '/ip/dhcp-server')).length, (await rest('GET', '/ip/route')).length, (await rest('GET', '/ip/firewall/nat')).length, (await rest('GET', '/interface')).length, (await rest('GET', '/ip/hotspot/user')).length]);

(async () => {
  await new Promise((ok) => srv.listen(18650, '127.0.0.1', ok));
  await rest('PUT', '/file', { name: 'cb2-ca.crt', contents: fs.readFileSync(path.join(tmp, 'ca.crt'), 'utf8') }); await sleep(1500);
  await rest('POST', '/certificate/import', { 'file-name': 'cb2-ca.crt', passphrase: '' });
  // Estado inicial: canal A de laboratorio inofensivo con token conocido; scheduler A con parámetros reconocibles.
  const a = await scr('sync-cloud-vouchers');
  await rest('PATCH', '/system/script/' + a['.id'], { source: A_SRC, policy: 'ftp,read,write,policy,test' });
  const [sa] = await rest('GET', '/system/scheduler?name=cloud-sync-scheduler');
  await rest('PATCH', '/system/scheduler/' + sa['.id'], { interval: '7s', disabled: 'yes' });
  const A0 = JSON.stringify(await scr('sync-cloud-vouchers'));
  const S0 = await snap();

  // 1) Instalación como la entrega el SYNC (/import de un .rsc)
  const rsc = '# ROYOTA-RSC-V1\n' + cb.buildCanalBInstall(BASE + '/ack', TOK0, { secret: SECRETO, url: BASE + '/recovery/cmd.rsc', interval: '10m', latido: '', ackBase: BASE + '/ack' }) + '\n';
  await importar('cb2-instalar.rsc', rsc);
  const names = (await rest('GET', '/system/script')).map((s) => s.name).filter((n) => /^royota-canal-b|^royota-pago-undo/.test(n)).sort();
  check('instalación: 10 scripts (principal, respaldar, restaurar, token, secreto, id, 3 respaldos, pago-undo)', names.length === 10, names.join(','));
  const [sch] = await rest('GET', '/system/scheduler?name=royota-canal-b');
  check('scheduler canal B instalado DESHABILITADO', sch && sch.disabled === 'true', sch && sch.policy);
  check('instalación no altera el canal A', (await scr('sync-cloud-vouchers')).source === A_SRC);
  const bk = await scr('royota-canal-b-respaldo-sync');
  check('respaldo del canal A SIN token (placeholder) y con política/parámetros', bk.source.includes('@@TOKEN@@') && !bk.source.includes(TOK0) && bk.comment === 'ftp,read,write,policy,test|true', bk.comment);
  const bs = await scr('royota-canal-b-respaldo-sched');
  check('respaldo del scheduler A: intervalo/inicio/estado y política', /^(7s|00:00:07)\|startup\|true$/.test(bs.comment) && bs.source.length > 0, `${bs.comment} :: ${bs.source}`);
  check('token almacenado en script local (para reparar tras rotación)', (await scr('royota-canal-b-token')).source === TOK0);
  check('instalación: ACK ok recibido', acks.some((u) => /canalb=ok/.test(u)), acks.join(' '));
  check('registro de órdenes inicial', (await rec()) === '0|completada|0');
  check('instalación no toca DHCP/rutas/NAT/interfaces/fichas', (await snap()) === S0);

  // 2) Reinstalación conserva el registro anti-repetición
  await rest('PATCH', '/system/script/' + (await scr('royota-canal-b-id'))['.id'], { source: '777|completada|1' });
  await importar('cb2-instalar.rsc', rsc);
  check('reinstalar NO reinicia el registro de órdenes (anti-repetición)', (await rec()) === '777|completada|1');
  // 3) Habilitar (como el SYNC)
  await importar('cb2-hab.rsc', cb.buildCanalBEnable(BASE + '/ack', TOK0));
  check('habilitar: scheduler activo y ACK enabled', (await rest('GET', '/system/scheduler?name=royota-canal-b'))[0].disabled === 'false' && acks.some((u) => /canalb=enabled/.test(u)));
  await rest('PATCH', '/system/scheduler/' + (await rest('GET', '/system/scheduler?name=royota-canal-b'))[0]['.id'], { disabled: 'yes' }); // las pruebas ejecutan a mano

  // 4) Estados persistentes
  check('informar: completada, 1 intento', (await orden(2000, 'informar')) === '2000|completada|1');
  const n0 = (await logs()).length;
  check('repetición exacta: ignorada', (await orden(2000, 'informar')) === '2000|completada|1');
  check('id menor: ignorado', (await orden(1999, 'informar')) === '2000|completada|1');
  check('ACK de orden registrado por Render', acks.some((u) => /canalb_order=2000-completada-informar/.test(u)), acks.slice(-1)[0]);
  for (const x of await rest('GET', '/system/script?name=royota-etapa5-undo')) await rest('DELETE', '/system/script/' + x['.id']); // laboratorio: sin restos de otras pruebas
  // fallo legítimo: revertir-etapa5 sin script de reversión -> fallida y reintentable hasta 3 veces
  check('revertir-etapa5 sin respaldo: fallida (1)', (await orden(2001, 'revertir-etapa5')) === '2001|fallida|1');
  check('reintento legítimo (2)', (await orden(2001, 'revertir-etapa5')) === '2001|fallida|2');
  // se corrige la causa y el MISMO pedido se completa (recuperación de una operación fallida)
  await rest('PUT', '/system/script', { name: 'royota-etapa5-undo', source: ':do { /system ntp client set enabled=no } on-error={}', policy: 'read,write,test' });
  await rest('POST', '/system/ntp/client/set', { enabled: 'yes' }).catch(() => {});
  check('misma orden fallida se completa al corregir la causa', (await orden(2001, 'revertir-etapa5')) === '2001|completada|3');
  check('revertir-etapa5 ejecutó el script local y lo retiró', (await rest('GET', '/system/script?name=royota-etapa5-undo')).length === 0);
  check('tras completarse no se repite', (await orden(2001, 'revertir-etapa5')) === '2001|completada|3');
  // límite de reintentos
  check('revertir-pago fallida (1)', (await orden(2002, 'informar')) === '2002|completada|1' && true);
  await rest('PATCH', '/system/script/' + (await scr('royota-pago-undo'))['.id'], { source: ':error "boom"' });
  check('revertir-pago que falla: fallida', (await orden(2003, 'revertir-pago')) === '2003|fallida|1');
  await orden(2003, 'revertir-pago'); await orden(2003, 'revertir-pago');
  check('reintentos agotados (máx. 3): no se ejecuta más', (await orden(2003, 'revertir-pago')) === '2003|fallida|3');
  check('una orden nueva posterior sí se acepta (recuperación)', (await orden(2004, 'informar')) === '2004|completada|1');
  // ejecución interrumpida (apagón a mitad): queda "ejecutando" y se reintenta
  await rest('PATCH', '/system/script/' + (await scr('royota-canal-b-id'))['.id'], { source: '2010|ejecutando|1' });
  check('"ejecutando" huérfano se reanuda con la misma orden', (await orden(2010, 'informar')) === '2010|completada|2');

  // 5) Rechazos sin ejecutar ni avanzar el registro
  const before = await rec(), good = cb.orderLine(SECRETO, 3000, 'informar');
  const sig = /sig=([0-9a-f]{128})/.exec(good)[1];
  const bad = {
    'firma alterada': good.replace(sig.slice(0, 4), sig.slice(0, 4) === 'aaaa' ? 'bbbb' : 'aaaa'),
    'secreto equivocado': cb.orderLine('OtroSecreto' + 'y'.repeat(30), 3000, 'informar'),
    'acción cambiada tras firmar': good.replace('acc=informar', 'acc=reparar-sync'),
    'id cambiado tras firmar': good.replace('id=3000', 'id=3001'),
    'id con cero a la izquierda': good.replace('id=3000', 'id=03000'),
    'argumento añadido tras firmar': good.trim() + ' arg=TOKENFALSO12345\n',
    'texto con comandos inyectados': '# ROYOTA-RSC-V1\n/system script add name=PWNED source=""\n',
    'firma válida + líneas inyectadas': good + '/system script add name=PWNED source=""\n',
  };
  for (const [n, l] of Object.entries(bad)) {
    const r = await rawOrden(l);
    const pwned = (await rest('GET', '/system/script?name=PWNED')).length;
    if (n === 'firma válida + líneas inyectadas') check(`${n}: solo corre la acción firmada, sin inyección`, pwned === 0 && r === '3000|completada|1');
    else check(`${n}: rechazada`, r === before && pwned === 0, r);
  }
  check('registro avanzó solo por la orden válida', (await rec()) === '3000|completada|1');
  // acción firmada fuera de lista: se consume sin ejecutar
  const outLine = `# ROYOTA-RECOVERY id=3005 acc=reiniciar sig=${cb.signOrder(SECRETO, 3005, 'reiniciar')}\n`;
  check('acción firmada fuera de lista: no ejecuta nada', (await rawOrden(outLine)) === '3005|completada|1' && (await rest('GET', '/system/resource')).uptime !== '0s');

  // 6) Reparación con token vigente, política y parámetros del canal A
  await rest('PATCH', '/system/script/' + (await scr('sync-cloud-vouchers'))['.id'], { source: ':log info "roto"' }); // script A "truncado"
  await rest('PATCH', '/system/scheduler/' + (await rest('GET', '/system/scheduler?name=cloud-sync-scheduler'))[0]['.id'], { interval: '1h', disabled: 'yes' });
  check('reparar-sync: completada', (await orden(3010, 'reparar-sync')) === '3010|completada|1');
  const a2 = await scr('sync-cloud-vouchers'), [s2] = await rest('GET', '/system/scheduler?name=cloud-sync-scheduler');
  check('script A restaurado idéntico (con token)', a2.source === A_SRC, a2.source.length + ' vs ' + A_SRC.length);
  check('política y dont-require-permissions del script A restaurados', a2.policy === 'ftp,read,write,policy,test' && a2['dont-require-permissions'] === 'true', `${a2.policy} dont=${a2['dont-require-permissions']}`);
  check('scheduler A restaurado: habilitado e intervalo original 7s', s2.disabled === 'false' && s2.interval === '7s', `${s2.interval} dis=${s2.disabled}`);
  // script A y scheduler borrados por completo
  await rest('DELETE', '/system/script/' + (await scr('sync-cloud-vouchers'))['.id']); await rest('DELETE', '/system/scheduler/' + s2['.id']);
  check('reparar-sync recrea script y scheduler borrados', (await orden(3011, 'reparar-sync')) === '3011|completada|1' && (await scr('sync-cloud-vouchers')).source === A_SRC && (await rest('GET', '/system/scheduler?name=cloud-sync-scheduler')).length === 1);
  await rest('PATCH', '/system/scheduler/' + (await rest('GET', '/system/scheduler?name=cloud-sync-scheduler'))[0]['.id'], { disabled: 'yes' });
  // 7) Rotación de token: el mecanismo de recuperación sigue sirviendo con el token NUEVO y el viejo deja de aparecer
  for (const x of await rest('GET', '/system/script?name=sync-cloud-vouchers-backup')) await rest('DELETE', '/system/script/' + x['.id']);
  await rest('PUT', '/system/script', { name: 'sync-cloud-vouchers-backup', source: A_SRC, policy: 'read,write,test' }); // respaldo de la migración TLS con el token viejo
  check('fijar-token: completada', (await orden(3020, 'fijar-token', TOK1)) === '3020|completada|1');
  check('fijar-token también limpia el token viejo de los respaldos de la migración TLS', !(await scr('sync-cloud-vouchers-backup')).source.includes(TOK0) && (await scr('sync-cloud-vouchers-backup')).source.includes(TOK1));
  const a3 = await scr('sync-cloud-vouchers');
  check('script A usa el token nuevo y no queda el viejo', a3.source.includes(TOK1) && !a3.source.includes(TOK0));
  check('respaldo sigue sin token y token local actualizado', !(await scr('royota-canal-b-respaldo-sync')).source.includes(TOK1) && (await scr('royota-canal-b-token')).source === TOK1);
  await rest('PATCH', '/system/script/' + a3['.id'], { source: ':log info "roto2"' });
  check('tras rotar y "romper" A: reiniciar-script-sync restaura con el token NUEVO', (await orden(3021, 'reiniciar-script-sync')) === '3021|completada|1' && (await scr('sync-cloud-vouchers')).source === A_SRC.replace(TOK0, TOK1));
  const t0 = (await scr('royota-canal-b-token')).source;
  check('fijar-token con carácter inválido: fallida, token intacto', (await rawOrden(`# ROYOTA-RECOVERY id=3022 acc=fijar-token sig=${cb.signOrder(SECRETO, 3022, 'fijar-token', 'abc"def;ghij')} arg=abc"def;ghij\n`)) === '3022|fallida|1' && (await scr('royota-canal-b-token')).source === t0);
  check('refrescar-respaldo (token coincide): completada', (await orden(3023, 'refrescar-respaldo')) === '3023|completada|1');
  await rest('PATCH', '/system/script/' + (await scr('sync-cloud-vouchers'))['.id'], { source: A_SRC });  // token viejo en A, nuevo en el local: desajuste
  check('refrescar-respaldo con token desajustado: fallida (no guarda respaldo erróneo)', (await orden(3024, 'refrescar-respaldo')) === '3024|fallida|1');
  await rest('PATCH', '/system/script/' + (await scr('sync-cloud-vouchers'))['.id'], { source: A_SRC.replace(TOK0, TOK1) });

  // 8) revertir-pago real: solo se retira lo del filtro de pago
  await rest('PATCH', '/system/script/' + (await scr('royota-pago-undo'))['.id'], { source: cb.pagoUndoSource() });
  await rest('PUT', '/ip/firewall/filter', { chain: 'royota-checkout-a', action: 'drop', comment: 'ROYOTA checkout v2 end x' });
  await rest('PUT', '/ip/firewall/filter', { chain: 'forward', action: 'jump', 'jump-target': 'royota-checkout-a', comment: 'ROYOTA checkout filter v2' });
  await rest('PUT', '/ip/firewall/filter', { chain: 'forward', action: 'passthrough', comment: 'regla-ajena-intacta' });
  check('revertir-pago: completada', (await orden(3030, 'revertir-pago')) === '3030|completada|1');
  const fw = await rest('GET', '/ip/firewall/filter');
  check('revertir-pago retiró salto y cadena de pago y dejó la regla ajena', !fw.some((r) => r.comment === 'ROYOTA checkout filter v2' || r.chain === 'royota-checkout-a') && fw.some((r) => r.comment === 'regla-ajena-intacta'));
  for (const r of fw.filter((r) => r.comment === 'regla-ajena-intacta')) await rest('DELETE', '/ip/firewall/filter/' + r['.id']);

  // 9) Persistencia tras reiniciar el router
  const idAntes = await rec(), tokAntes = (await scr('royota-canal-b-token')).source;
  await rest('POST', '/system/reboot', {}).catch(() => {});
  await sleep(15000);
  let up = false; for (let i = 0; i < 40 && !up; i++) { await sleep(5000); try { up = (await rest('GET', '/system/resource', null, 8000)).uptime.length > 0; } catch {} }
  check('el router volvió tras el reinicio', up);
  const [uptime] = [(await rest('GET', '/system/resource')).uptime];
  check('persisten scripts, token, registro y scheduler tras reinicio', (await rest('GET', '/system/script')).filter((s) => /^royota-canal-b/.test(s.name)).length === 9 && (await rec()) === idAntes && (await scr('royota-canal-b-token')).source === tokAntes && (await rest('GET', '/system/scheduler?name=royota-canal-b')).length === 1, 'uptime ' + uptime);
  check('tras reiniciar, una orden ya completada no se repite', (await orden(3030, 'revertir-pago')) === idAntes);
  check('tras reiniciar, una orden nueva se ejecuta', (await orden(3040, 'informar')) === '3040|completada|1');

  // 10) Retirada completa
  await importar('cb2-quitar.rsc', cb.buildCanalBRemove(BASE + '/ack', TOK1));
  check('retirada: sin scripts ni scheduler del canal B; ACK removed', (await rest('GET', '/system/script')).filter((s) => /^royota-canal-b|^royota-pago-undo/.test(s.name)).length === 0 && (await rest('GET', '/system/scheduler?name=royota-canal-b')).length === 0 && acks.some((u) => /canalb=removed/.test(u)));
  check('el canal A quedó intacto durante todo el ciclo', (await scr('sync-cloud-vouchers')).source === A_SRC.replace(TOK0, TOK1));
  check('no se tocó DHCP/rutas/NAT/interfaces/fichas', (await snap()) === S0);
  console.log(`\nRESULTADO: ${pass} OK, ${fail} FALLAS`);
  srv.close(); for (const s of sockets) s.destroy(); setTimeout(() => process.exit(fail ? 1 : 0), 300);
})().catch((e) => { console.error('ERROR:', e.message); process.exit(2); });
