'use strict';
/**
 * Prueba en el CHR de laboratorio (127.0.0.1:18080) del script real de inicio de sesion y de los eventos de vencimiento.
 * No toca produccion ni el router real. Ejecutar desde la raiz: node scripts/test-chr-router-funciones.cjs
 * Cubre: vinculacion al primer dispositivo, reconexion con el mismo dispositivo, tiempo continuo,
 * tope a medianoche (Colombia), vencimiento por programador, limpieza de medianoche que conserva fichas nunca usadas,
 * recuperacion de vencimientos tras reinicio.
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const rec = require(path.join(process.cwd(), 'src/services/mikrotik-reconnection'));

const CHR = 'http://127.0.0.1:18080/rest';
const AUTH = 'Basic ' + Buffer.from('chr-test-admin:TestPass!2026').toString('base64');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function rest(method, p, body) {
  const r = await fetch(CHR + p, { method, headers: { Authorization: AUTH, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const t = await r.text();
  if (!r.ok) { const e = new Error(`${method} ${p} ${r.status} ${t}`); e.status = r.status; throw e; }
  return t ? JSON.parse(t) : null;
}
const POLICY = 'read,write,test,policy,reboot,sensitive';
const MAC1 = 'AA:BB:CC:00:00:01', MAC2 = 'AA:BB:CC:00:00:02';
const ok = (m) => console.log('OK', m);

async function setClock(date, time) { await rest('POST', '/system/clock/set', { date, time }); await sleep(600); }
async function runSource(name, source) {
  for (const s of await rest('GET', `/system/script?name=${name}`)) await rest('DELETE', `/system/script/${s['.id']}`);
  await rest('PUT', '/system/script', { name, source, policy: POLICY });
  try { await rest('POST', '/system/script/run', { number: name }); return null; } catch (e) { return e.message; }
}
const login = (user, mac, dur = '1h') => runSource('lab-login', `:local user "${user}"; :local "mac-address" "${mac}"; ${rec.buildProfileOnLoginScript(dur)}`);
const getUser = async (n) => (await rest('GET', `/ip/hotspot/user?name=${n}`))[0];
const sched = async (n) => (await rest('GET', `/system/scheduler?name=exp-${n}`))[0];
const expOf = (u) => Number(/EXP:(\d+)/.exec(u.comment || '')[1]);

(async () => {
  await setClock('2026-12-06', '10:00:00');
  const clock = await rest('GET', '/system/clock'); console.log('reloj CHR:', JSON.stringify({ date: clock.date, time: clock.time, tz: clock['time-zone-name'] }));
  for (const n of ['U1', 'U2', 'U3', 'U4', 'U5']) { for (const u of await rest('GET', `/ip/hotspot/user?name=${n}`)) await rest('DELETE', `/ip/hotspot/user/${u['.id']}`); await rest('PUT', '/ip/hotspot/user', { name: n, password: n }); }
  for (const s of await rest('GET', '/system/scheduler')) if (/^exp-U/.test(s.name)) await rest('DELETE', `/system/scheduler/${s['.id']}`);

  // 1) Primera activacion: vincula el dispositivo, registra ACT/EXP y crea el programador de vencimiento.
  assert.equal(await login('U2', MAC1), null);
  let u2 = await getUser('U2'), s2 = await sched('U2');
  assert.equal(u2['mac-address'], MAC1); assert.match(u2.comment, /ACT:.*EXP:\d+/); assert.ok(s2, 'programador exp-U2');
  assert.match(s2['start-time'], /^11:00:0[0-3]$/);
  ok('1. Primera activacion: dispositivo vinculado, ACT/EXP registrados, vence en 1 h (11:00:00)');

  // 2) Reconexion con el mismo dispositivo 20 min despues: sin reiniciar el tiempo.
  const exp0 = expOf(u2); await setClock('2026-12-06', '10:20:00');
  assert.equal(await login('U2', MAC1), null);
  u2 = await getUser('U2'); s2 = await sched('U2');
  assert.equal(expOf(u2), exp0); assert.match(s2['start-time'], /^11:00:0[0-3]$/); assert.equal((u2.comment.match(/ACT:/g) || []).length, 1);
  ok('2. Reconexion con el mismo dispositivo: tiempo continuo (mismo vencimiento, sin renovar)');

  // 3) Otro dispositivo con la misma ficha: rechazado, vinculacion intacta.
  const err = await login('U2', MAC2);
  assert.match(String(err), /vinculada a otro dispositivo/); assert.equal((await getUser('U2'))['mac-address'], MAC1);
  ok('3. Otro dispositivo rechazado: "ficha vinculada a otro dispositivo"');

  // 4) El programador de vencimiento elimina la ficha cuando llega la hora (sin saltos de reloj).
  for (const u of await rest('GET', '/ip/hotspot/user?name=U6')) await rest('DELETE', '/ip/hotspot/user/' + u['.id']);
  await rest('PUT', '/ip/hotspot/user', { name: 'U6', password: 'U6' });
  assert.equal(await login('U6', MAC1, '1m'), null); assert.ok(await sched('U6'));
  await sleep(75000);
  assert.equal(await getUser('U6'), undefined); assert.equal(await sched('U6'), undefined);
  ok('4. A la hora de vencimiento el programador elimina la ficha vencida (1 min real)');

  // 5) Tope a medianoche: ficha de 1 h activada 23:30 vence a las 00:00:00.
  await setClock('2026-12-06', '23:30:00');
  assert.equal(await login('U3', MAC1), null);
  const u3 = await getUser('U3'); assert.match(u3.comment, /ACT:.*EXP:[0-9]+/); assert.equal(await sched('U3'), undefined, 'cruza medianoche: la elimina la limpieza de medianoche (paso 6)');
  ok('5. Activada a las 23:30 (1 h): registrada con ACT/EXP y sin programador propio; la limpieza de medianoche la vence a las 00:00');

  // 6) Limpieza de medianoche: elimina fichas iniciadas y conserva las nunca usadas.
  await setClock('2026-12-06', '23:00:00'); assert.equal(await login('U4', MAC1, '2h'), null);
  assert.ok(await getUser('U4') && await getUser('U1'));
  await setClock('2026-12-07', '00:00:05');
  assert.equal(await runSource('lab-midnight', rec.buildSafeMidnightResetOnEvent()), null);
  assert.equal(await getUser('U4'), undefined); assert.equal(await getUser('U3'), undefined);
  const u1 = await getUser('U1'); assert.ok(u1 && !/ACT:/.test(u1.comment || '')); assert.equal(await sched('U4'), undefined);
  ok('6. Limpieza de medianoche: fichas activadas eliminadas, ficha nunca usada (U1) conservada');

  // 7) Recuperacion tras reinicio: vence lo vencido y respeta lo vigente.
  await setClock('2026-12-07', '10:00:00'); for (const n of ['U4', 'U5']) if (!(await getUser(n))) await rest('PUT', '/ip/hotspot/user', { name: n, password: n }); assert.equal(await login('U4', MAC1), null); assert.equal(await login('U5', MAC2, '3h'), null);
  await rest('POST', '/system/scheduler/remove', { numbers: (await sched('U4'))['.id'] }).catch(() => {});
  await setClock('2026-12-07', '11:30:00');
  assert.equal(await runSource('lab-recovery', rec.buildStartupMidnightRecoveryOnEvent()), null);
  assert.equal(await getUser('U4'), undefined); assert.ok(await getUser('U5'));
  ok('7. Recuperacion tras reinicio: ficha vencida eliminada, vigente conservada');

  // 8) Ficha nunca usada tras todo lo anterior sigue disponible para vincularse.
  assert.equal(await login('U1', MAC2), null); assert.equal((await getUser('U1'))['mac-address'], MAC2);
  ok('8. Ficha conservada se activa normalmente con su primer dispositivo');
  console.log('OK test-chr-router-funciones');
})().catch((e) => { console.error('FALLO:', e.message); process.exit(1); });
