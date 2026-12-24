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

// 1. Lo que se envía al router.
{
  const r = d.buildRelief();
  assert.match(r, /free-hdd-space\] < 65536\) do=\{ \/console clear-history/, 'el router solo libera si le falta espacio');
  const b = d.buildDedupe(7);
  assert.match(b, /find where chain="royota-checkout-filter" and dynamic=no and comment="ROYOTA checkout drop v1 7"\]/);
  assert.match(b, /:len \$f\] > 1\) do=\{ \/ip firewall filter remove \[:pick \$f 1 401\] \}/, 'conserva la primera copia');
  for (const x of [r, b]) assert.doesNotMatch(x, /reboot|shutdown|reset-configuration|\/file|\/user |password|token/i, 'no reinicia, no borra archivos ni toca credenciales');
  for (const bad of [0, 79, 1.5, '1"', null, undefined, NaN]) assert.throws(() => d.buildDedupe(bad));
  ok('libera solo si falta espacio y borra solo copias repetidas de las 78 reglas viejas');
}
// 2. Espacio.
{
  const r = d.createDiskRecovery();
  assert.equal(r.nextRsc(T0), '', 'sin reporte no envía nada');
  r.observe(rep(5_000_000, 78), T0); assert.equal(r.nextRsc(T0), '', 'con espacio no envía nada');
  r.observe(rep(null, null), T0); assert.equal(r.nextRsc(T0), '', 'un reporte incompleto no dispara nada');
  r.observe(rep(0, 78), T0); assert.match(r.nextRsc(T0 + 5_000), /clear-history/); assert.equal(r.nextRsc(T0 + 10_000), '', 'una sola vez');
  r.observe(rep(0, 78), T0 + 15 * 60_000); assert.equal(r.nextRsc(T0 + 15 * 60_000), '', 'no insiste antes de 6 h');
  r.observe(rep(0, 78), T0 + 7 * 3600_000); assert.match(r.nextRsc(T0 + 7 * 3600_000), /clear-history/);
  assert.equal(r.summary().disk_relief_at, new Date(T0 + 7 * 3600_000).toISOString());
  ok('con el disco lleno libera el historial una vez cada 6 h como máximo');
}
// 3. Reinicio con la configuración vieja.
{
  const r = d.createDiskRecovery();
  assert.equal(r.onReboot(), true);
  assert.match(r.nextRsc(T0), /clear-history/, 'tras un reinicio, primero el espacio');
  r.observe(rep(270_336, 20_565), T0 + 5_000);
  assert.equal(r.nextRsc(T0 + 10_000), '', 'espera a que el router recupere el espacio');
  const seen = []; let t = T0 + d.RELIEF_SETTLE_MS;
  for (let i = 0; i < 1000; i++) { const x = r.nextRsc(t); if (x) seen.push([t, Number(x.match(/v1 (\d+)"/)[1])]); t += 5_000; }
  assert.deepEqual(seen.map((x) => x[1]), Array.from({ length: 78 }, (_, i) => i + 1), 'una tanda por regla, en orden');
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i][0] - seen[i - 1][0] >= d.BATCH_GAP_MS, 'tandas separadas');
  r.observe(rep(4_300_000, 78), t); assert.equal(r.nextRsc(t), ''); assert.equal(r._state.passes, 0);
  ok('tras un reinicio con 20.565 reglas libera, espera y limpia en 78 tandas separadas');
}
// 4. No insiste sin fin y se recupera en el siguiente reinicio.
{
  const r = d.createDiskRecovery(); let t = T0; let tandas = 0;
  for (let k = 0; k < 6; k++) { r.observe(rep(5_000_000, 9_000), t); for (let i = 0; i < 100; i++) { if (r.nextRsc(t)) tandas++; t += d.BATCH_GAP_MS; } }
  assert.equal(tandas, 78 * d.MAX_PASSES, 'como máximo 3 pasadas si algo impide borrar');
  r.onReboot(); assert.match(r.nextRsc(t), /clear-history/); r.observe(rep(5_000_000, 9_000), t); assert.notEqual(r.nextRsc(t + d.RELIEF_SETTLE_MS), '');
  ok('máximo 3 pasadas por arranque');
}
// 5. Un reporte en medio de la limpieza no la reinicia.
{
  const r = d.createDiskRecovery(); r.observe(rep(5_000_000, 20_565), T0); let t = T0;
  for (let i = 0; i < 30; i++) { assert.ok(r.nextRsc(t)); t += d.BATCH_GAP_MS; }
  r.observe(rep(5_000_000, 12_000), t); assert.match(r.nextRsc(t), /v1 31"/); assert.equal(r._state.passes, 1);
  ok('un reporte a mitad de la limpieza la deja continuar donde iba');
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
  assert.match(src, /bindingsReportDue\(touchedBindings, storageDue && !rebooted\)/, 'recién reiniciado no reporta la lista vieja de dispositivos');
  assert.match(src, /const fullRsc = \(\(diskRsc \? diskRsc \+ '\\n' : ''\) \+ rscCommands/, 'la revisión del disco va primero');
  const h = require('../src/services/mikrotik-router-health'); h._reset();
  assert.equal(h.storageReportDue(T0), true); assert.equal(h.storageReportDue(T0 + 60_000), false); h.forceStorageReport(); assert.equal(h.storageReportDue(T0 + 65_000), true);
  ok('el reporte sale enseguida tras un reinicio y la revisión del disco va antes que la recarga');
}
console.log(`${n} grupos de pruebas OK`);
