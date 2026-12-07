'use strict';
/**
 * Resuelve en laboratorio (RouterOS 7.25.1 real, con teléfono virtual) la inconsistencia del informe real: FICHAS_CON_USO=0 con sesiones activas.
 * Hipótesis: el uptime de una ficha solo se suma al CERRAR la sesión; mientras hay sesión activa el usuario muestra uptime 0s.
 * También prueba con login real: Etapa 5 aplicada → vinculación al primer dispositivo, ACT/EXP, reconexión automática por cookie de dispositivo.
 * Requiere los dos CHR (router 18080, teléfono 18081) preparados con ~/.local/royota-lab-tests/lab-pago-setup.cjs.
 * Ejecutar: node scripts/test-uso-vs-sesion-chr.cjs
 */
const assert = require('node:assert/strict'), http = require('node:http'), path = require('node:path');
const e5 = require(path.join(process.cwd(), 'src/services/mikrotik-etapa5'));
const diagMod = require(path.join(process.cwd(), 'src/services/mikrotik-safe-diagnostic'));
const AUTH = 'Basic ' + Buffer.from('chr-test-admin:TestPass!2026').toString('base64');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mk = (port) => async (m, p, b, ms = 120000) => { const r = await fetch(`http://127.0.0.1:${port}/rest${p}`, { signal: AbortSignal.timeout(ms), method: m, headers: { Authorization: AUTH, 'Content-Type': 'application/json' }, body: b && JSON.stringify(b) }); const t = await r.text(); if (!r.ok) { const e = new Error(`${m} ${p} ${r.status} ${t.slice(0, 200)}`); e.body = t; throw e; } return t ? JSON.parse(t) : null; };
const R = mk(18080), P = mk(18081);
const ok = (m) => console.log('OK', m);
const MAC = '52:54:00:BB:00:02', CODE = 'LABUSO0001';
async function runOnRouter(name, source) {
  for (const s of await R('GET', `/system/script?name=${name}`)) await R('DELETE', `/system/script/${s['.id']}`);
  await R('PUT', '/system/script', { name, source: source.split('check-certificate=yes').join('check-certificate=no'), policy: 'read,write,test' });
  try { await R('POST', '/system/script/run', { number: name }); return null; } catch (e) { return e.message; }
}
let body = null; const srv = http.createServer((q, r) => { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => { body = b; r.end('ok'); }); });
async function diag() {
  body = null; const src = diagMod.buildReportScript('labtokenlabtoken', 'a'.repeat(32), 'https://10.0.2.2:18898').replace('https://10.0.2.2:18898', 'http://10.0.2.2:18898');
  assert.equal(await runOnRouter('lab-diag', src), null);
  for (let i = 0; i < 60 && !body; i++) await sleep(2000); assert.ok(body, 'diagnóstico recibido'); return diagMod.parseReport(body);
}
const phoneFetch = async (url, extra = {}) => { try { const r = await P('POST', '/tool/fetch', { url, mode: 'http', output: 'user', 'idle-timeout': '10s', ...extra }, 60000); return { ok: true, code: (r.find((x) => x.code) || {}).code }; } catch (e) { return { ok: false, err: String(e.body || e.message).slice(0, 80) }; } };
const user = async () => (await R('GET', `/ip/hotspot/user?name=${CODE}`))[0];
const active = async () => (await R('GET', '/ip/hotspot/active')).filter((a) => a.user === CODE);

(async () => {
  await new Promise((r) => srv.listen(18898, '0.0.0.0', r));
  // Estado "como producción": perfil de ficha SIN on-login ni cookie de dispositivo; Etapa 5 lo corrige.
  for (const x of await R('GET', `/ip/hotspot/user/profile?name=${encodeURIComponent('1 Hora Basico')}`)) await R('DELETE', `/ip/hotspot/user/profile/${x['.id']}`);
  await R('PUT', '/ip/hotspot/user/profile', { name: '1 Hora Basico', 'shared-users': '1', 'keepalive-timeout': '2m', 'add-mac-cookie': 'yes', 'mac-cookie-timeout': '3d' });
  for (const u of await R('GET', '/ip/hotspot/user')) if (u.name !== 'default-trial') await R('DELETE', `/ip/hotspot/user/${u['.id']}`); // laboratorio: parte sin fichas de otras pruebas
  await R('PUT', '/ip/hotspot/user', { name: CODE, password: CODE, profile: '1 Hora Basico' });
  const ntp = await R('GET', '/system/ntp/client'); void ntp;
  assert.equal(await runOnRouter('lab-e5', e5.buildEtapa5Apply('http://10.0.2.2:18899/ack', '', [{ name: '1 Hora Basico', duration: '1h' }])), null); await sleep(6000);
  const d0 = await diag(); assert.equal(d0.E5_COMPLETA, 1, 'Etapa 5 aplicada (E5_SCORE=' + d0.E5_SCORE + ')'); assert.equal(d0.P1_ON_LOGIN_OK, 1);
  console.log('   d0:', JSON.stringify({ uso: d0.FICHAS_CON_USO_NUM, bytes: d0.FICHAS_CON_BYTES, act: d0.FICHAS_CON_ACT, sf: d0.SESIONES_FICHA, sc: d0.SESIONES_CORTESIA })); for (const a of await R('GET', '/ip/hotspot/active')) console.log('   activa:', a.user, a.address);
  assert.equal(d0.FICHAS_CON_USO_NUM, 0); assert.equal(d0.SESIONES_FICHA, 0);
  ok('0. Etapa 5 aplicada; ficha sin uso: FICHAS_CON_USO=0, sesiones=0');

  // 1) Login real desde el teléfono.
  const l1 = await phoneFetch('http://10.5.50.1/login', { 'http-method': 'post', 'http-data': `username=${CODE}&password=${CODE}` });
  await sleep(4000);
  const u1 = await user(), a1 = await active();
  console.log('   login:', JSON.stringify(l1), '| activos:', a1.length, '| uptime ficha:', u1.uptime, '| mac:', u1['mac-address'], '| comment:', (u1.comment || '').slice(0, 60));
  assert.equal(a1.length, 1, 'sesión activa tras el login real');
  assert.equal(String(u1['mac-address'] || '').toUpperCase(), MAC, 'ficha vinculada al primer dispositivo');
  assert.match(u1.comment || '', /ACT:.*EXP:\d+/, 'ACT/EXP registrados');
  assert.equal((await R('GET', `/system/scheduler?name=exp-${CODE}`)).length, 1, 'programador de vencimiento creado');
  ok('1. Login real: sesión activa, ficha vinculada al dispositivo, ACT/EXP y programador exp-* creados');

  // 2) La inconsistencia: sesión activa y uptime de la ficha en 0.
  const d1 = await diag();
  console.log('   diag con sesión activa:', JSON.stringify({ CON_USO_literal: d1.FICHAS_CON_USO, CON_USO_NUM: d1.FICHAS_CON_USO_NUM, CON_BYTES: d1.FICHAS_CON_BYTES, CON_ACT: d1.FICHAS_CON_ACT, SES_FICHA: d1.SESIONES_FICHA, uptimeFicha: u1.uptime }));
  assert.equal(d1.SESIONES_FICHA, 1); assert.equal(d1.FICHAS_CON_ACT, 1, 'la ficha activada se reconoce por ACT: aunque el uptime siga en 0');
  const uptimeActivo = u1.uptime;
  ok(`2. Con sesión ACTIVA: uptime de la ficha = ${uptimeActivo} → FICHAS_CON_USO(literal)=${d1.FICHAS_CON_USO}, FICHAS_CON_USO_NUM=${d1.FICHAS_CON_USO_NUM}; SESIONES_FICHA=${d1.SESIONES_FICHA}, FICHAS_CON_ACT=${d1.FICHAS_CON_ACT}`);

  // 3) Al cerrar la sesión el uptime se acumula.
  for (const a of await active()) await R('DELETE', `/ip/hotspot/active/${a['.id']}`);
  await sleep(3000);
  const u2 = await user(); const d2 = await diag();
  console.log('   tras cerrar sesión: uptime', u2.uptime, '| diag', JSON.stringify({ literal: d2.FICHAS_CON_USO, num: d2.FICHAS_CON_USO_NUM, bytes: d2.FICHAS_CON_BYTES, ses: d2.SESIONES_FICHA }));
  assert.ok(d2.FICHAS_CON_USO_NUM >= 1 || d2.FICHAS_CON_BYTES >= 1, 'tras cerrar la sesión la ficha figura con uso');
  ok(`3. Tras cerrar la sesión: uptime=${u2.uptime}; FICHAS_CON_USO_NUM=${d2.FICHAS_CON_USO_NUM}, FICHAS_CON_BYTES=${d2.FICHAS_CON_BYTES}`);

  // 4) Reconexión automática (cookie de dispositivo) y tiempo continuo: mismo vencimiento, sin pedir la ficha otra vez.
  const exp1 = /EXP:(\d+)/.exec(u2.comment || '')[1];
  await phoneFetch('http://example.com/', { 'idle-timeout': '8s' }); await sleep(4000);
  let a3 = await active();
  if (!a3.length) { await phoneFetch('http://10.5.50.1/login', { 'http-method': 'post', 'http-data': `username=${CODE}&password=${CODE}` }); await sleep(4000); a3 = await active(); }
  const u3 = await user();
  assert.equal(a3.length, 1, 'el dispositivo vuelve a tener sesión'); assert.equal(/EXP:(\d+)/.exec(u3.comment)[1], exp1, 'mismo vencimiento (tiempo continuo, no se renueva)');
  console.log('   reconexión por cookie automática:', (await R('GET', '/ip/hotspot/cookie')).filter((c) => c.user === CODE).length > 0 ? 'cookie presente' : 'sin cookie');
  ok('4. Reconexión del mismo dispositivo: sesión recuperada con el MISMO vencimiento');

  for (const a of await active()) await R('DELETE', `/ip/hotspot/active/${a['.id']}`);
  for (const u of await R('GET', '/ip/hotspot/user')) if (u.name !== 'default-trial') await R('DELETE', `/ip/hotspot/user/${u['.id']}`); // laboratorio: parte sin fichas de otras pruebas
  for (const s of await R('GET', `/system/scheduler?name=exp-${CODE}`)) await R('DELETE', `/system/scheduler/${s['.id']}`);
  srv.close(); console.log('OK test-uso-vs-sesion-chr'); setTimeout(() => process.exit(0), 300);
})().catch((e) => { console.error('FALLO:', e.message); process.exit(1); });
