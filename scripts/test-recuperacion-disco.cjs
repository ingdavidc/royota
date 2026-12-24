'use strict';
// Pruebas de la recuperación del disco lleno del router (sin red ni Firestore).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const d = require('../src/services/mikrotik-disk-recovery');

let n = 0;
const ok = (m) => { n++; console.log('OK', m); };
const T0 = Date.parse('2026-12-24T04:00:00Z');
const API = 'https://royota-bot.onrender.com';
const TOK = 'clave-de-prueba-123456';
const envio = { apiBase: API, token: TOK };
const paso = (x) => /^# ROYOTA disco: paso de limpieza/.test(x);
const soloMemoria = (x) => /^# ROYOTA disco: paso de limpieza \(solo en memoria\)/.test(x);
const quieto = { log: () => {}, now: () => T0 };

// 1. Lo que se envía al router.
{
  const x = d.buildStep(envio);
  const m = d.buildStep({ ...envio, force: true });
  const re = new RegExp(x.match(/and dynamic=no and comment~"([^"]+)"\]/)[1].replace('\\$', '$'));
  for (let i = 1; i <= 78; i++) assert.ok(re.test(`ROYOTA checkout drop v1 ${i}`));
  for (const c of ['ROYOTA checkout drop v1 0', 'ROYOTA checkout drop v1 79', 'ROYOTA checkout drop v1 178', 'ROYOTA checkout drop v1 7x', 'ROYOTA checkout drop v2 7', 'ROYOTA exento 7', 'x ROYOTA checkout drop v1 7']) assert.ok(!re.test(c), c);
  for (const s of [x, m]) {
    assert.equal((s.match(/ filter remove /g) || []).length, s === x ? 2 : 1, 'un solo borrado de reglas, además de la regla de prueba');
    assert.match(s, /\/ip firewall filter remove \$x; :set r \[:len \$x\]/, 'borra solo las copias reunidas');
    assert.match(s, /find where chain="royota-checkout-filter" and dynamic=no and comment~/, 'solo reglas de esa cadena');
    assert.match(s, /:while \(\(\$d < 78\) && \(\$p < \$n\) && \(\$p < 600\)\)/, 'busca la primera copia de cada una de las 78');
    assert.match(s, /:if \(\$d = 78\) do=\{ :set x \(\$x, \[:pick \$f \$p \(\$p \+ \$b\)\]\) \}/, 'solo con las 78 vistas toma lo que sigue');
    assert.match(s, /\(\$up - \$royotaDisco\) < 4m\)\) do=\{ :error "otro paso en curso" \}/, 'dos pasos no se enciman');
    assert.match(s, /\n {2}:set royotaDisco ""\n\} on-error=\{\}\n$/, 'suelta el candado también si algo falla');
    assert.doesNotMatch(s, /reboot|shutdown|reset-configuration|reset-html|\/user |password| set \[|\/system (script|scheduler) (add|set|remove)/i, 'no reinicia ni toca usuarios o programadores'); assert.deepEqual(s.match(/[\w-]+\.backup/g), s === x ? ['auto-before-reset.backup'] : null, 'ningún otro respaldo');
    assert.match(s, /disk-step\?n=" \. \$n \. "&r=" \. \$r \. "&f=" \. \[\/system resource get free-hdd-space\] \. "&h=" \. \$h \. "&a=" \. \$a \. "&p=" \. \$q\) http-header-field="X-Sync-Token:clave-de-prueba-123456" check-certificate=yes output=none/, 'informa el resultado con TLS');
    assert.ok(!s.includes('token='), 'la clave no va en la dirección');
    for (const [a, b] of [['{', '}'], ['[', ']'], ['(', ')']]) { const t = s.replace(/"(\\.|[^"\\])*"/g, ''); assert.equal(t.split(a).length, t.split(b).length, `${a}${b} equilibrados`); }
  }
  assert.match(x, /:if \(\[\/system resource get free-hdd-space\] < 163840\) do=\{\n\s+:onerror m in=\{ \/console clear-history; :set h 1 \}/, 'libera el historial solo si falta espacio');
  assert.match(x, /:while \(\(\$h = 1\) && \(\$w < 15\) && \(\[\/system resource get free-hdd-space\] < 163840\)\) do=\{ :delay 2s;/, 'espera el espacio, máximo 30 s');
  assert.deepEqual(d.SPARE_FILES, ['hotspot/radvert.html', 'hotspot/xml/WISPAccessGatewayParam.xsd', 'auto-before-reset.backup'], 'solo dos páginas de fábrica y el respaldo de antes de configurar el router');
  assert.equal((x.match(/\/file remove/g) || []).length, 1); assert.doesNotMatch(m, /\/file/, 'en memoria no quita archivos');
  assert.match(x, /:local i \[\/file find where name=\("flash\/" \. \$z\) or name=\$z\]/, 'busca el archivo por su nombre exacto');
  assert.match(x, /:while \(\(\$g < 5\) && \(\[\/system resource get free-hdd-space\] < 163840\)\) do=\{ :do \{ \/ip firewall filter add chain=royota-guardar action=accept disabled=yes comment="ROYOTA guardar"; \/ip firewall filter remove \[find where comment="ROYOTA guardar"\] \}/, 'hace reintentar el guardado con una regla deshabilitada que quita enseguida'); assert.doesNotMatch(m, /ROYOTA guardar/);
  assert.match(x, /:foreach z in=\{"hotspot\/radvert\.html";"hotspot\/xml\/WISPAccessGatewayParam\.xsd";"auto-before-reset\.backup"\} do=\{ :if \(\(\[\/system resource get free-hdd-space\] < 163840\) && \(\$v = 0\)\) do=\{/, 'una por vez, solo si todavía falta espacio y ningún perfil muestra anuncios');
  assert.match(x, /find where name=\("flash\/" \. \$z\) or name=\$z\]\n\s+:if \(\[:len \$i\] = 1\) do=\{ :do \{ \/file remove \$i;/, 'por su nombre exacto');
  assert.ok(x.indexOf('clear-history') < x.indexOf('/file remove') && x.indexOf('/file remove') < x.indexOf('filter remove'), 'primero el historial, después la página y al final las reglas');
  assert.match(x, /:if \(\(\$n > 78\) && \(\$s >= 163840\)\) do=\{/, 'sin espacio para guardar no borra ninguna regla');
  assert.match(x, /:local b 600; :if \(\$s > 524288\) do=\{ :set b 1200 \}; :if \(\$s > 1048576\) do=\{ :set b 1800 \}/, 'tandas según el espacio libre'); assert.match(m, /:local b 1800; *\n/, 'en memoria el espacio no limita la tanda');
  assert.doesNotMatch(m, /clear-history/); assert.match(m, /:if \(\(\$n > 78\)\) do=\{/, 'solo en memoria: borra aunque falte espacio');
  for (const mala of [{ apiBase: 'http://x.co', token: TOK }, { apiBase: API, token: 'a b' }, { apiBase: API, token: '' }, { apiBase: 'https://x.co/"', token: TOK }]) assert.throws(() => d.buildStep(mala));
  ok('cada paso libera espacio solo si falta y borra solo copias repetidas de las 78 reglas viejas');
}
// 2. Resultado que envía el router.
{
  assert.deepEqual(d.parseStep({ n: '20535', r: '600', f: '315392', h: '1', a: '0', p: '10' }), { n: 20535, r: 600, f: 315392, h: 1, a: 0, p: 10 });
  assert.deepEqual(d.parseStep({ n: '78' }), { n: 78, r: -1, f: null, h: null, a: 0, p: null });
  assert.equal(d.parseStep({ n: '78', r: '-1', p: '-1' }).p, null); assert.equal(d.parseStep({ n: '78', h: '9' }).h, null);
  for (const mal of [{}, { n: '' }, { n: '-1' }, { n: 'x' }, { n: '1.5' }, { n: '9'.repeat(13) }, { n: ['1', '2'] }]) assert.throws(() => d.parseStep(mal), JSON.stringify(mal));
  ok('valida el resultado de cada paso');
}
// 3. Un router sano: un solo paso y todo sigue normal.
{
  const r = d.createDiskRecovery(quieto);
  assert.equal(r.busy(T0), true, 'al arrancar el servidor todavía no se sabe cómo está el router');
  assert.ok(paso(r.nextRsc(envio, T0))); assert.equal(r.nextRsc(envio, T0 + 5_000), '', 'espera el resultado');
  r.onStep({ n: 78, r: 0, f: 4_100_000, h: 0, p: 10 });
  assert.equal(r.busy(T0 + 6_000), false); assert.equal(r.takeDone(), true); assert.equal(r.takeDone(), false, 'avisa una sola vez');
  assert.equal(r.nextRsc(envio, T0 + 10_000), ''); assert.equal(r.summary().disk_cleanup, ''); assert.equal(r.summary().disk_relief, ''); assert.equal(r.summary().disk_sched_policies, 10);
  r.observe({ free_hdd: 4_100_000, v1_rules: 78 }, T0 + 60_000); r.observe({ free_hdd: null, v1_rules: null }, T0 + 60_000); r.observe(null); assert.equal(r.nextRsc(envio, T0 + 61_000), '', 'con todo en orden no envía nada más');
  ok('con el router sano envía un solo paso');
}
// 4. Limpieza completa: cada resultado pide el siguiente paso; mientras tanto, nada pesado.
{
  const r = d.createDiskRecovery(quieto); r.onReboot(T0);
  assert.equal(r.holdReload(T0), true, 'la recarga espera el primer resultado');
  let v = 20_535; let t = T0; let pasos = 0;
  while (r.busy(t) && pasos < 100) {
    assert.ok(paso(r.nextRsc(envio, t)), 'el siguiente paso sale en el SYNC que sigue al resultado');
    pasos++; t += 30_000; const b = v > 78 ? Math.min(600, v - 78) : 0; r.onStep({ n: v, r: b, f: 300_000, h: pasos === 1 ? 1 : 0, p: 10 }); v -= b;
    if (pasos === 1) { assert.equal(r.holdReload(t), false); assert.equal(r.summary().disk_cleanup, 'faltan 19857 repetidas'); assert.equal(r.summary().disk_relief, 'historial liberado'); }
    t += 5_000;
  }
  assert.equal(v, 78); assert.equal(pasos, Math.ceil((20_535 - 78) / 600) + 1); assert.equal(r.takeDone(), true); assert.equal(r.nextRsc(envio, t), '');
  assert.equal(r.summary().disk_relief, 'historial liberado', 'recuerda qué pasó con el historial');
  ok(`limpia 20.535 reglas en ${pasos} pasos seguidos`);
}
// 5. Pasos o resultados que se pierden.
{
  const r = d.createDiskRecovery(quieto); r.onReboot(T0);
  assert.ok(paso(r.nextRsc(envio, T0))); assert.equal(r.nextRsc(envio, T0 + d.RESEND_MS - 1), ''); assert.ok(paso(r.nextRsc(envio, T0 + d.RESEND_MS)), 'sin resultado se repite');
  assert.equal(r.holdReload(T0 + d.RELOAD_HOLD_MS - 1), true); assert.equal(r.holdReload(T0 + d.RELOAD_HOLD_MS), false, 'la recarga no espera más de 2 min');
  assert.equal(r.busy(T0 + d.NO_RESULT_MS - 1), true); assert.equal(r.busy(T0 + d.NO_RESULT_MS), false, 'sin ningún resultado, lo demás sigue a los 10 min');
  assert.ok(paso(r.nextRsc(envio, T0 + d.NO_RESULT_MS + 60_000)), 'y los pasos se siguen intentando');
  let t = T0 + d.NO_RESULT_MS + 61_000; r.onStep({ n: 5_000, r: 600, f: 300_000 }); assert.equal(r.busy(t), true, 'con repetidas confirmadas vuelve a esperar');
  assert.ok(paso(r.nextRsc(envio, t))); assert.equal(r.nextRsc(envio, t + d.RESEND_NEXT_MS - 1), '', 'un paso puede tardar más de un minuto'); assert.ok(paso(r.nextRsc(envio, t + d.RESEND_NEXT_MS)));
  assert.equal(r.nextRsc(envio, T0 + d.MAX_ACTIVE_MS + 1), ''); assert.equal(r.busy(T0 + d.MAX_ACTIVE_MS + 1), false, 'máximo una hora'); assert.equal(r.takeDone(), true);
  r.onStep({ n: 4_000, r: 0, f: 0 }); assert.equal(r.nextRsc(envio, T0 + d.MAX_ACTIVE_MS + 2), '', 'un resultado atrasado no reactiva nada');
  ok('repite lo que se pierde y no detiene lo demás sin necesidad');
}
// 6. Sin espacio para guardar.
{
  const r = d.createDiskRecovery(quieto); let t = T0;
  for (let i = 1; i <= d.NO_SPACE_TRIES; i++) { const x = r.nextRsc(envio, t); assert.ok(paso(x) && !soloMemoria(x), `intento ${i}`); r.onStep({ n: 20_535, r: 0, f: 0, h: 1, p: 10 }); t += 40_000; }
  assert.ok(soloMemoria(r.nextRsc(envio, t)), 'a los tres intentos limpia en memoria'); r.onStep({ n: 20_535, r: 600, f: 0, h: 0, p: 10 }); assert.match(r.summary().disk_cleanup, /faltan 19857 repetidas, solo en memoria/);
  r.onReboot(t); assert.ok(!soloMemoria(r.nextRsc(envio, t)), 'en el siguiente arranque vuelve a intentar guardar');
  const g = d.createDiskRecovery(quieto); g.nextRsc(envio, T0); g.onStep({ n: 20_535, r: 600, f: 192_512, h: d.RELIEF.DENIED, a: 1, p: 3 }); assert.ok(!soloMemoria(g.nextRsc(envio, T0 + 5_000)), 'con permisos limitados consigue el espacio de otra forma y sigue guardando');
  assert.equal(g.summary().disk_relief, 'el router negó liberar el historial; archivos sin uso quitados: 1'); assert.equal(g.summary().disk_sched_policies, 3);
  const h = d.createDiskRecovery(quieto); h.nextRsc(envio, T0); h.onStep({ n: 20_535, r: 0, f: 100_000, h: 1 }); h.nextRsc(envio, T0 + 5_000); h.onStep({ n: 20_535, r: 600, f: 300_000, h: 1 }); assert.equal(h._state.noSpace, 0); assert.ok(!soloMemoria(h.nextRsc(envio, T0 + 10_000)), 'si consigue espacio sigue guardando');
  ok('sin espacio limpia solo en memoria, y vuelve a intentar guardar en el siguiente arranque');
}
// 7. Reportes de memoria periódicos.
{
  const r = d.createDiskRecovery(quieto); const sano = (t) => { r.nextRsc(envio, t); r.onStep({ n: 78, r: 0, f: 5_000_000 }); r.takeDone(); }; sano(T0);
  let t = T0 + 3_600_000; r.observe({ free_hdd: 0, v1_rules: 78 }, t); assert.equal(r.busy(t), false, 'liberó el historial hace menos de 6 h');
  t = T0 + d.RELIEF_EVERY_MS; r.observe({ free_hdd: 0, v1_rules: 78 }, t); assert.ok(paso(r.nextRsc(envio, t)), 'con el disco lleno lo intenta cada 6 h'); r.onStep({ n: 78, r: 0, f: 0, h: 1 }); r.observe({ free_hdd: 0, v1_rules: 78 }, t + 60_000); assert.equal(r.nextRsc(envio, t + 60_000), '');
  r.observe({ free_hdd: d.MIN_SPACE, v1_rules: 78 }, t + 2 * d.RELIEF_EVERY_MS); assert.equal(r.nextRsc(envio, t + 2 * d.RELIEF_EVERY_MS), '', 'con 160 KB o más no hace falta');
  for (let i = 0; i < d.MAX_SESSIONS; i++) { r.observe({ free_hdd: 0, v1_rules: 9_000 }, t); assert.equal(r.busy(t), true); sano(t); }
  r.observe({ free_hdd: 0, v1_rules: 9_000 }, t); assert.equal(r.busy(t), false, 'máximo 3 limpiezas por arranque'); r.onReboot(t); assert.equal(r.busy(t), true, 'un reinicio empieza de nuevo');
  ok('un reporte con repetidas reinicia la limpieza, sin insistir sin fin');
}
// 8. Interruptor.
{
  process.env.ENABLE_DISK_RECOVERY = 'false';
  const r = d.createDiskRecovery(quieto); r.onReboot(T0); r.observe({ free_hdd: 0, v1_rules: 20_535 }, T0);
  assert.equal(r.nextRsc(envio, T0), ''); assert.equal(r.busy(T0), false); assert.equal(r.holdReload(T0), false);
  delete process.env.ENABLE_DISK_RECOVERY;
  ok('ENABLE_DISK_RECOVERY=false lo apaga');
}
// 9. Integración en la ruta.
{
  const src = fs.readFileSync(path.join(__dirname, '../src/routes/mikrotik.js'), 'utf8');
  assert.match(src, /const fullRsc = \(\(diskRsc \? [^;]*rscCommands/, 'el paso del disco va de primero');
  assert.match(src, /router\.get\('\/sync\/disk-step', async \(req, res\) => \{\s+res\.setHeader\('Content-Type', 'text\/plain'\);\s+if \(!verifySyncToken\(req\)\) return res\.status\(403\)/, 'el resultado exige la clave del SYNC');
  for (const f of ['routerHealth.exemptDue(', 'routerHealth.storageReportDue(', 'routerHealth.diskReportDue(', 'routerHealth.bindingsReportDue(']) assert.ok(src.includes('libre && ' + f), `${f} espera a que termine la limpieza`);
  ok('la ruta envía el paso primero y nada pesado mientras limpia');
}
console.log(`\n${n} grupos OK`);
