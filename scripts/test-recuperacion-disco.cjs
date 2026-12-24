'use strict';
// Pruebas de la recuperación del disco lleno del router (sin red ni Firestore).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const d = require('../src/services/mikrotik-disk-recovery');

let n = 0;
const ok = (m) => { n++; console.log('OK', m); };
const T0 = Date.parse('2026-12-24T04:00:00Z');
const rep = (free, v1) => ({ free_hdd: free, v1_rules: v1 });
const esTanda = (x) => /borrar reglas repetidas/.test(x);
const tandasPara = (v1) => Math.ceil((v1 - d.DISTINCT_RULES) / d.BATCH) + 1;

// 1. Lo que se envía al router.
{
  const r = d.buildRelief();
  const lineas = r.trim().split('\n').slice(1);
  assert.equal(lineas.length, 2);
  for (const l of lineas) assert.match(l, /^:do \{ :if \(\[\/system resource get free-hdd-space\] < 163840\) do=\{ .* \} on-error=\{\}$/, 'cada paso solo si falta espacio, y un fallo no detiene el resto');
  assert.match(lineas[0], /\/console clear-history/);
  assert.match(lineas[1], /find where name="auto-before-reset\.backup" or name="flash\/auto-before-reset\.backup"\]; :if \(\[:len \$b\] = 1\) do=\{ \/file remove \$b;/, 'borra solo el respaldo automático viejo, por su nombre exacto');
  assert.equal((r.match(/\/file remove/g) || []).length, 1);
  assert.equal((r.match(/:while \(\(\$w < 15\) && \(\[\/system resource get free-hdd-space\] < 163840\)\) do=\{ :delay 2s; :set w \(\$w \+ 1\) \}/g) || []).length, 2, 'espera el espacio, máximo 30 s en cada paso');
  const b = d.buildDedupe(5);
  const re = b.match(/and dynamic=no and comment~"([^"]+)"\]/)[1].replace('\\$', '$');
  const v1 = new RegExp(re);
  for (let i = 1; i <= 78; i++) assert.ok(v1.test(`ROYOTA checkout drop v1 ${i}`));
  for (const x of ['ROYOTA checkout drop v1 0', 'ROYOTA checkout drop v1 79', 'ROYOTA checkout drop v1 178', 'ROYOTA checkout drop v1 7x', 'ROYOTA checkout drop v2 7', 'ROYOTA exento 7', 'x ROYOTA checkout drop v1 7']) assert.ok(!v1.test(x), x);
  assert.match(b, /:foreach i in=\[:pick \$f 0 78\][^\n]*:set d \(\$d \+ 1\)/, 'comprueba que las 78 primeras sean distintas');
  assert.match(b, /:if \(\$d = 78\) do=\{ \/ip firewall filter remove \[:pick \$f 78 678\] \} else=\{/, 'entonces todas las demás son copias: borra las más viejas, seguidas');
  assert.match(b, /comment="ROYOTA checkout drop v1 5"\]\n\s+:if \(\[:len \$f\] > 1\) do=\{ \/ip firewall filter remove \[:pick \$f 1 600\] \}/, 'si no, solo copias de una regla, conservando la primera');
  assert.match(b, /^[^\n]*\n:do \{\n  :if \(\[\/system resource get free-hdd-space\] < 163840\) do=\{ :error "sin espacio/, 'sin espacio para guardar no borra ninguna regla');
  assert.equal((b.match(/ remove /g) || []).length, 2);
  assert.equal((b.match(/chain="royota-checkout-filter" and dynamic=no/g) || []).length, 2);
  for (const bad of [0, 79, 1.5, '1"', null, NaN]) assert.throws(() => d.buildDedupe(bad));
  for (const x of [r, b]) assert.doesNotMatch(x, /reboot|shutdown|reset-configuration|\/user |password|token/i, 'no reinicia ni toca credenciales');
  assert.doesNotMatch(b, /\/file/);
  ok('consigue espacio solo si falta y borra solo copias repetidas de las 78 reglas viejas');
}
// 2. Espacio.
{
  const r = d.createDiskRecovery();
  assert.equal(r.nextRsc(T0), '', 'sin reporte no envía nada');
  r.observe(rep(5_000_000, 78), T0); assert.equal(r.nextRsc(T0), '', 'con espacio no envía nada');
  r.observe(rep(null, null), T0); assert.equal(r.nextRsc(T0), '', 'un reporte incompleto no dispara nada');
  r.observe(rep(d.MIN_SPACE, 78), T0); assert.equal(r.nextRsc(T0), '');
  r.observe(rep(0, 78), T0); const x = r.nextRsc(T0 + 5_000); assert.match(x, /espacio inicial/); assert.ok(!esTanda(x), 'sin reinicio no manda tandas'); assert.equal(r.nextRsc(T0 + 10_000), '', 'una sola vez');
  r.observe(rep(0, 78), T0 + 15 * 60_000); assert.equal(r.nextRsc(T0 + 15 * 60_000), '', 'no insiste antes de 6 h');
  r.observe(rep(0, 78), T0 + 7 * 3600_000); assert.match(r.nextRsc(T0 + 7 * 3600_000), /espacio inicial/);
  assert.equal(r.summary().disk_relief_at, new Date(T0 + 7 * 3600_000).toISOString());
  ok('con el disco lleno busca espacio una vez cada 6 h como máximo');
}
// 3. Reinicio con la configuración vieja.
{
  const r = d.createDiskRecovery();
  assert.equal(r.onReboot(), true);
  const x = r.nextRsc(T0); assert.match(x, /espacio inicial/); assert.ok(x.indexOf('espacio inicial') < x.indexOf('borrar reglas repetidas') && esTanda(x), 'tras un reinicio, primero el espacio y una tanda');
  r.observe(rep(270_336, 19_965), T0 + 5_000);
  assert.equal(r.summary().disk_cleanup, `pasada 1, faltan ${tandasPara(19_965)} tandas`);
  assert.equal(r.nextRsc(T0 + 10_000), '', 'el primer minuto es para recargar fichas y dispositivos');
  const seen = []; let t = T0 + d.RELIEF_SETTLE_MS; let pedidos = 0;
  for (let i = 0; i < 400; i++) { const y = r.nextRsc(t); if (y) { assert.ok(esTanda(y)); seen.push(t); } if (r.takeReportRequest()) { pedidos++; assert.ok(y, 'el reporte sale con la última tanda'); } t += 5_000; }
  assert.equal(seen.length, tandasPara(19_965)); assert.equal(pedidos, 1, 'pide el reporte una sola vez, al terminar');
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i] - seen[i - 1] >= d.BATCH_GAP_MS, 'tandas separadas');
  r.observe(rep(4_300_000, 78), t); assert.equal(r.nextRsc(t), ''); assert.equal(r._state.passes, 0); assert.equal(r.summary().disk_cleanup, '');
  ok(`tras un reinicio con 20.565 reglas consigue espacio, espera y limpia en ${seen.length} tandas separadas`);
}
// 4. No insiste sin fin; vuelve a intentar al liberar espacio o en el siguiente reinicio.
{
  const r = d.createDiskRecovery(); let t = T0; let tandas = 0;
  r.observe(rep(0, 9_000), t); r.nextRsc(t); t += d.RELIEF_SETTLE_MS;
  for (let k = 0; k < 6; k++) { r.observe(rep(5_000, 9_000), t); for (let i = 0; i < 40; i++) { if (r.nextRsc(t)) tandas++; t += d.BATCH_GAP_MS; } }
  assert.equal(tandas, tandasPara(9_000) * d.MAX_PASSES, 'como máximo 3 pasadas si no hay dónde guardar');
  t = T0 + 7 * 3600_000; r.observe(rep(5_000, 9_000), t); assert.ok(!esTanda(r.nextRsc(t))); assert.ok(esTanda(r.nextRsc(t + d.RELIEF_SETTLE_MS)), 'a las 6 h busca espacio e intenta de nuevo');
  r.onReboot(); assert.ok(esTanda(r.nextRsc(t + 3600_000))); r.observe(rep(5_000_000, 9_000), t + 3600_000); assert.ok(esTanda(r.nextRsc(t + 3600_000 + d.RELIEF_SETTLE_MS)));
  ok('máximo 3 pasadas por cada vez que se busca espacio');
}
// 5. Un reporte en medio de la limpieza no la reinicia, y uno sin repetidas la termina.
{
  const r = d.createDiskRecovery(); r.observe(rep(5_000_000, 20_565), T0); let t = T0;
  for (let i = 0; i < 10; i++) { assert.ok(esTanda(r.nextRsc(t))); t += d.BATCH_GAP_MS; }
  r.observe(rep(5_000_000, 14_000), t); assert.equal(r._state.left, tandasPara(20_565) - 10); assert.equal(r._state.passes, 1);
  r.observe(rep(5_000_000, 78), t); assert.equal(r.nextRsc(t), '', 'sin repetidas no envía más');
  ok('un reporte a mitad de la limpieza la deja continuar, y uno limpio la termina');
}
// 6. Interruptor.
{
  process.env.ENABLE_DISK_RECOVERY = 'false';
  const r = d.createDiskRecovery(); assert.equal(r.onReboot(), false); r.observe(rep(0, 20_565), T0); assert.equal(r.nextRsc(T0 + 3600_000), '');
  delete process.env.ENABLE_DISK_RECOVERY;
  ok('ENABLE_DISK_RECOVERY=false lo apaga');
}
// 7. Conexión con el SYNC.
{
  const src = fs.readFileSync(path.join(__dirname, '../src/routes/mikrotik.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(src, /diskRecovery\.observe\(report, now\);/);
  assert.match(src, /rebooted = await rebootResync\.observe\(uptime\);\n\s+if \(rebooted\) routerHealth\.forceStorageReport\(\);/);
  assert.match(src, /if \(!\(rebooted && diskRecovery\.onReboot\(\)\)\) resyncRsc = await rebootResync\.nextChunk\(\);/);
  assert.match(src, /const diskRsc = diskRecovery\.nextRsc\(\);\n\s+if \(diskRecovery\.takeReportRequest\(\)\) routerHealth\.forceStorageReport\(\);/, 'al terminar una pasada se pide el reporte');
  assert.match(src, /bindingsReportDue\(touchedBindings, storageDue && !rebooted\)/, 'recién reiniciado no reporta la lista vieja de dispositivos');
  assert.match(src, /const fullRsc = \(\(diskRsc \? diskRsc \+ '\\n' : ''\) \+ rscCommands/, 'la revisión del disco va primero');
  const h = require('../src/services/mikrotik-router-health'); h._reset();
  assert.equal(h.storageReportDue(T0), true); assert.equal(h.storageReportDue(T0 + 60_000), false); h.forceStorageReport(); assert.equal(h.storageReportDue(T0 + 65_000), true);
  ok('el reporte sale enseguida tras un reinicio y la revisión del disco va antes que la recarga');
}
console.log(`${n} grupos de pruebas OK`);
