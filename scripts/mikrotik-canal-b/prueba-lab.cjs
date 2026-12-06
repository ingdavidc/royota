'use strict';
// Pruebas del canal B contra el CHR de laboratorio (127.0.0.1:18080). NO toca produccion ni el router real.
// Ejecutar:  node scripts/mikrotik-canal-b/prueba-lab.cjs
const https = require('node:https'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
const { execFileSync } = require('node:child_process');
const { build } = require('./instalar.cjs'), { linea, firma } = require('./firmar.cjs');
const CHR = 'http://127.0.0.1:18080/rest', AUTH = 'Basic ' + Buffer.from('chr-test-admin:TestPass!2026').toString('base64');
const SECRETO = 'lab-secreto-canal-b-' + 'x'.repeat(24), URL_B = 'https://10.0.2.2:18650/recovery/cmd.rsc', LATIDO = 'https://10.0.2.2:18650/latido';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function rest(m, p, b, t = 120000) { const r = await fetch(CHR + p, { method: m, headers: { Authorization: AUTH, 'Content-Type': 'application/json' }, body: b && JSON.stringify(b), signal: AbortSignal.timeout(t) }); const x = await r.text(); if (!r.ok) throw new Error(`${m} ${p} ${r.status} ${x.slice(0, 300)}`); return x ? JSON.parse(x) : null; }
let pass = 0, fail = 0; const res = [];
const check = (nombre, cond, extra = '') => { (cond ? pass++ : fail++); res.push(`${cond ? 'OK  ' : 'FALLA'} ${nombre}${extra ? ' | ' + extra : ''}`); console.log(res[res.length - 1]); };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-')), ssl = (...a) => execFileSync('openssl', a, { cwd: tmp, stdio: 'pipe' });
function pki(n) { ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', n + 'ca.key', '-out', n + 'ca.crt', '-subj', '/CN=Lab' + n, '-days', '30'); ssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', n + 'srv.key', '-out', n + 'srv.csr', '-subj', '/CN=10.0.2.2'); fs.writeFileSync(path.join(tmp, n + 'ext'), 'subjectAltName=IP:10.0.2.2\nbasicConstraints=CA:FALSE\n'); ssl('x509', '-req', '-in', n + 'srv.csr', '-CA', n + 'ca.crt', '-CAkey', n + 'ca.key', '-CAcreateserial', '-out', n + 'srv.crt', '-days', '30', '-extfile', n + 'ext'); }
const rd = (f) => fs.readFileSync(path.join(tmp, f));
// NOTA: el script se ejecuta con /execute (el REST /system/script/run devuelve vacio el resultado de fetch as-value; es un artefacto del REST, no del scheduler).
// Servidor de prueba: 'resp' define la respuesta de /recovery/cmd.rsc
let resp = { status: 200, body: '' }; const hits = { cmd: 0, latido: [] }; const sockets = new Set();
function srv(n, port) { const s = https.createServer({ key: rd(n + 'srv.key'), cert: rd(n + 'srv.crt') }, (q, r) => {
  if (q.url.startsWith('/latido')) { hits.latido.push(q.url); r.writeHead(200); return r.end('ok'); }
  hits.cmd++; if (resp.hang) return; if (resp.redirect) { r.writeHead(302, { Location: resp.redirect }); return r.end(); }
  if (resp.stream) { r.writeHead(200, { 'Content-Type': 'text/plain' }); const chunk = Buffer.alloc(1 << 20, 0x41); let i = 0; const w = () => { while (i++ < resp.stream) { if (!r.write(chunk)) return r.once('drain', w); } r.end(); }; return w(); }
  r.writeHead(resp.status, { 'Content-Type': 'text/plain' }); r.end(resp.body); }); s.on('connection', (c) => { sockets.add(c); c.on('close', () => sockets.delete(c)); }); return new Promise((ok) => s.listen(port, '127.0.0.1', () => ok(s))); }
const logs = async () => (await rest('GET', '/log')).map((l) => l.message);
const cbLogs = async () => (await logs()).filter((m) => /ROYOTA-CB/.test(m));
const scr = async (n) => (await rest('GET', '/system/script?name=' + n))[0];
const lastId = async () => (await scr('royota-canal-b-id')).source;
const snapA = async () => { const s = await scr('sync-cloud-vouchers'), [c] = await rest('GET', '/system/scheduler?name=cloud-sync-scheduler'); return JSON.stringify([s && s.source, s && s.policy, c && [c.interval, c['on-event'], c.policy, c.disabled, c['start-time']]]); };
async function correr() { const t = Date.now(); await rest('POST', '/execute', { script: '/system script run royota-canal-b', 'as-string': '' }); return Date.now() - t; }
async function setResp(r) { resp = r; }
let ID = 1000; const nid = () => ++ID;
(async () => {
  pki(''); pki('rogue');
  const s1 = await srv('', 18650), s2 = await srv('rogue', 18651);
  // CA de laboratorio en el CHR
  await rest('PUT', '/file', { name: 'cb-lab-ca.crt', contents: rd('ca.crt').toString() }); await sleep(1500);
  await rest('POST', '/certificate/import', { 'file-name': 'cb-lab-ca.crt', passphrase: '' });
  // Instalacion via .rsc generado (prueba el escapado) -- scheduler deshabilitado
  const rsc = build({ url: URL_B, latido: LATIDO, secreto: SECRETO });
  await rest('PUT', '/file', { name: 'cb-instalar.rsc', contents: rsc }); await sleep(1500);
  const A0 = await snapA();
  await rest('POST', '/import', { 'file-name': 'cb-instalar.rsc' });
  await rest('POST', '/file/remove', { numbers: 'cb-instalar.rsc' });
  const [main] = await rest('GET', '/system/script?name=royota-canal-b'), [sch] = await rest('GET', '/system/scheduler?name=royota-canal-b');
  check('instalacion via import: script, scheduler y 4 auxiliares', !!main && !!sch && (await rest('GET', '/system/script')).filter((x) => /^royota-canal-b/.test(x.name)).length === 5, `tam script ${main.source.length} B`);
  check('scheduler canal B queda DESHABILITADO por defecto', sch.disabled === 'true', `interval=${sch.interval} policy=${sch.policy}`);
  check('instalacion no altera el canal A', (await snapA()) === A0);
  check('respaldo sync = copia exacta del script A', (await scr('royota-canal-b-respaldo-sync')).source === JSON.parse(A0)[0]);
  const A1 = await snapA(); const okLine = (acc, id = nid()) => linea(SECRETO, id, acc);
  // 1) orden valida: informar
  await setResp({ status: 200, body: okLine('informar', 2000) }); hits.latido.length = 0; let ms = await correr();
  check('orden valida informar: id guardado', (await lastId()) === '2000', `${ms} ms`);
  check('orden valida informar: log de ejecucion', (await cbLogs()).some((m) => /orden 2000 ejecutada: informar/.test(m)));
  check('latido enviado con estado', hits.latido.length === 1, hits.latido[0]);
  // 2) repeticion y id menor
  const n0 = (await cbLogs()).length; await correr(); await setResp({ status: 200, body: okLine('informar', 1500) }); await correr();
  check('id repetido / menor: NO se ejecuta de nuevo', (await lastId()) === '2000' && (await cbLogs()).length === n0);
  // 3) firmas/formatos invalidos: no ejecutan ni avanzan el id
  const PW = '\n/system script add name=PWNED source=""\n/log warning PWNED\n/system reboot\n';
  const bad = {
    'firma alterada (1 caracter)': () => { const l = okLine('reparar-sync', 3000); return l.replace(/.$/m, (c) => c === 'a' ? 'b' : 'a').replace(/(sig=[0-9a-f]+)\n?$/, '$1') + PW; },
    'secreto equivocado': () => linea('otro-secreto-distinto-' + 'y'.repeat(20), 3001, 'reparar-sync') + PW,
    'accion cambiada tras firmar': () => okLine('informar', 3002).replace('acc=informar', 'acc=reparar-sync') + PW,
    'id cambiado tras firmar': () => okLine('informar', 3003).replace('id=3003', 'id=3999') + PW,
    'firma en MAYUSCULAS': () => okLine('informar', 3004).toUpperCase().replace('# ROYOTA-RECOVERY', '# ROYOTA-RECOVERY').replace('ACC=INFORMAR', 'acc=informar').replace('ID=3004', 'id=3004').replace('SIG=', 'sig='),
    'id con cero a la izquierda': () => `# ROYOTA-RECOVERY id=03005 acc=informar sig=${firma(SECRETO, '03005', 'informar')}\n`,
    'id negativo': () => `# ROYOTA-RECOVERY id=-3006 acc=informar sig=${firma(SECRETO, '-3006', 'informar')}\n`,
    'id desbordado': () => `# ROYOTA-RECOVERY id=99999999999999999999999 acc=informar sig=${firma(SECRETO, '99999999999999999999999', 'informar')}\n`,
    'id con inyeccion': () => `# ROYOTA-RECOVERY id=3007;/system/reboot acc=informar sig=${'0'.repeat(64)}\n`,
    'sin firma': () => '# ROYOTA-RECOVERY id=3008 acc=reparar-sync\n' + PW,
    'archivo .rsc clasico con comandos': () => '# ROYOTA-RSC-V1\n/system script add name=PWNED source=""\n/log warning PWNED\n',
    'HTML (pagina 200 de otro servicio)': () => '<!DOCTYPE html><html><body>/log warning PWNED</body></html>',
    'basura binaria': () => Buffer.from(Array.from({ length: 300 }, (_, i) => (i * 37) % 256)).toString('latin1'),
    'vacio': () => '',
    'solo cabecera sin campos': () => '# ROYOTA-RECOVERY \n',
    'linea de 5000 bytes': () => '# ROYOTA-RECOVERY id=3010 acc=informar sig=' + 'a'.repeat(5000) + '\n',
  };
  for (const [n, f] of Object.entries(bad)) { await setResp({ status: 200, body: f() }); await correr(); const logsAll = await logs(); check('malo: ' + n, (await lastId()) === '2000' && !logsAll.some((m) => /PWNED/.test(m)) && !(await rest('GET', '/system/script?name=PWNED')).length); }
  await setResp({ status: 200, body: '/system script add name=PWNED source=""\n'.repeat(40) + 'x'.repeat(100) }); await correr(); check('malo: archivo >600 bytes con comandos', !(await rest('GET', '/system/script?name=PWNED')).length && (await lastId()) === '2000');
  // 4) firma valida + lineas extra inyectadas: solo la accion firmada
  await setResp({ status: 200, body: okLine('informar', 4000) + PW.slice(0, 60) }); await correr();
  check('firma valida + lineas extra: solo corre la accion permitida', (await lastId()) === '4000' && !(await rest('GET', '/system/script?name=PWNED')).length);
  // 5) accion firmada pero fuera de la lista cerrada
  for (const acc of ['reboot', 'borrar-todo', '/system/reset-configuration', 'informar;reboot']) { const id = nid() + 5000; await setResp({ status: 200, body: linea(SECRETO, id, acc) }); const e0 = await snapA(); await correr(); check('accion firmada no permitida "' + acc + '": no ejecuta', (await snapA()) === e0 && (await lastId()) === String(id) && (await cbLogs()).some((m) => new RegExp('orden ' + id + ' con accion no permitida').test(m)) || ((await lastId()) === '4000' && (await snapA()) === e0 && (await cbLogs()).some((m) => /formato de orden/.test(m)))); }
  // 6) reparar-sync: script y scheduler A borrados
  const Aok = await snapA(); const ids = (n) => rest('GET', '/system/script?name=' + n).then((x) => x[0]);
  await rest('POST', '/system/script/remove', { numbers: (await ids('sync-cloud-vouchers'))['.id'] });
  await rest('POST', '/system/scheduler/remove', { numbers: (await rest('GET', '/system/scheduler?name=cloud-sync-scheduler'))[0]['.id'] });
  await setResp({ status: 200, body: okLine('reparar-sync', 7000) }); await correr();
  const Arep = JSON.parse(await snapA()), Aorig = JSON.parse(Aok);
  check('reparar-sync recrea script A identico', Arep[0] === Aorig[0], 'policy script=' + Arep[1] + ' (antes ' + Aorig[1] + ')');
  check('reparar-sync recrea scheduler A', !!Arep[2], JSON.stringify(Arep[2]) + ' (antes ' + JSON.stringify(Aorig[2]) + ')'); const rc0 = +(await rest('GET', '/system/scheduler?name=cloud-sync-scheduler'))[0]['run-count']; await sleep(12000); const rc1 = +(await rest('GET', '/system/scheduler?name=cloud-sync-scheduler'))[0]['run-count']; const sA = await scr('sync-cloud-vouchers'); check('scheduler A recreado vuelve a ejecutar el script A', rc1 > rc0 && +sA['run-count'] > 0, `run-count ${rc0} -> ${rc1}`);
  // 7) scheduler A deshabilitado + busy colgado + script corrupto
  const [cs] = await rest('GET', '/system/scheduler?name=cloud-sync-scheduler');
  await rest('PATCH', '/system/scheduler/' + cs['.id'], { disabled: 'true', interval: '1h' });
  await setResp({ status: 200, body: okLine('reparar-sync', 7100) }); await correr();
  const [cs2] = await rest('GET', '/system/scheduler?name=cloud-sync-scheduler'); check('reparar-sync rehabilita scheduler A e intervalo 5s', cs2.disabled === 'false' && cs2.interval === '5s');
  await rest('POST', '/system/script/add', { name: 'cb-tmp-busy', source: ':global royotaSyncBusy; :set royotaSyncBusy true;', policy: 'read,write,test' }); await rest('POST', '/execute', { script: '/system script run cb-tmp-busy', 'as-string': '' });
  const [ss] = await rest('GET', '/system/script?name=sync-cloud-vouchers'); await rest('PATCH', '/system/script/' + ss['.id'], { source: ':log info corrupto' });
  await rest('POST', '/system/script/add', { name: 'cb-tmp-lee', source: ':global royotaSyncBusy; :log info ("CBTEST busy=" . [:tostr $royotaSyncBusy]);', policy: 'read,write,test' });
  const busy = async () => { await rest('POST', '/execute', { script: '/system script run cb-tmp-lee', 'as-string': '' }); const L = (await logs()).filter((m) => /CBTEST/.test(m)); return L[L.length - 1]; };
  check('(precondicion) busyA colgado = true', /busy=true/.test(await busy()));
  await setResp({ status: 200, body: okLine('reiniciar-script-sync', 7200) }); await correr();
  const Ar = JSON.parse(await snapA());
  check('reiniciar-script-sync: limpia busyA', /busy=false/.test(await busy()));
  check('reiniciar-script-sync: restaura script A desde respaldo', Ar[0] === Aorig[0]);
  // 8) fallos del canal B: A intacto, busyB liberado, sin archivos
  const AF = await snapA(); const idAntes = await lastId();
  const fallos = { 'HTTP 404': { status: 404, body: 'x' }, 'HTTP 500': { status: 500, body: 'x' }, 'redirect a http plano': { redirect: 'http://10.0.2.2:18650/x' } };
  for (const [n, r] of Object.entries(fallos)) { await setResp(r); const t = await correr(); check('fallo ' + n + ': A intacto, id igual', (await snapA()) === AF && (await lastId()) === idAntes, t + ' ms'); }
  await setResp({ status: 200, body: okLine('informar', 8000) });
  // certificado de CA desconocida: cambiar URL a puerto 18651 (rogue)
  const [mn] = await rest('GET', '/system/script?name=royota-canal-b'); const orig = mn.source;
  await rest('PATCH', '/system/script/' + mn['.id'], { source: orig.replace(':18650/recovery', ':18651/recovery') }); let t = await correr();
  check('certificado de CA desconocida: se rechaza, no ejecuta', (await lastId()) === idAntes && (await cbLogs()).some((m) => /sin acceso a la URL/.test(m)), t + ' ms');
  await rest('PATCH', '/system/script/' + mn['.id'], { source: orig.replace(':18650/recovery', ':19999/recovery') }); t = await correr();
  check('servidor caido (conexion rechazada): termina sin romper', (await lastId()) === idAntes && (await snapA()) === AF, t + ' ms');
  await rest('PATCH', '/system/script/' + mn['.id'], { source: orig });
  await setResp({ hang: true }); t = await correr(); check('servidor que no responde: corta por idle-timeout y termina', t < 90000 && (await snapA()) === AF, t + ' ms');
  for (const c of sockets) c.destroy();
  await setResp({ stream: 200 }); const free0 = +(await rest('GET', '/system/resource')).free_memory || +(await rest('GET', '/system/resource'))['free-memory'];
  t = await correr(); const free1 = +(await rest('GET', '/system/resource'))['free-memory'];
  check('respuesta de 200 MB: no ejecuta nada, termina', (await lastId()) === idAntes && (await snapA()) === AF, `${t} ms; memoria libre ${Math.round(free0 / 1e6)} -> ${Math.round(free1 / 1e6)} MB`);
  for (const c of sockets) c.destroy();
  await setResp({ status: 200, body: okLine('informar', 8000) }); await correr();
  check('tras todos los fallos el canal B se recupera (busyB liberado)', (await lastId()) === '8000');
  check('no quedan archivos temporales del canal B', !(await rest('GET', '/file')).some((f) => /cmd|recovery|canal/i.test(f.name)));
  // 9) ejecucion automatica por scheduler
  const [sb] = await rest('GET', '/system/scheduler?name=royota-canal-b'); await setResp({ status: 200, body: okLine('informar', 9000) });
  await rest('PATCH', '/system/scheduler/' + sb['.id'], { disabled: 'false', interval: '20s' }); await sleep(45000);
  const [sb2] = await rest('GET', '/system/scheduler?name=royota-canal-b'); check('scheduler canal B ejecuta solo (interval 20s)', +sb2['run-count'] >= 1 && (await lastId()) === '9000', 'run-count=' + sb2['run-count']);
  await rest('PATCH', '/system/scheduler/' + sb['.id'], { disabled: 'true' });
  const [ca] = await rest('GET', '/system/scheduler?name=cloud-sync-scheduler'); check('canal A sigue ejecutando durante todo el ensayo', +ca['run-count'] > 20, 'run-count A=' + ca['run-count']);
  console.log(`\nRESUMEN: ${pass} OK, ${fail} FALLAS`); fs.writeFileSync(path.join(__dirname, 'ultimo-resultado.txt'), res.join('\n') + `\nRESUMEN: ${pass} OK, ${fail} FALLAS\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERROR PRUEBA:', e.message); process.exit(1); });
