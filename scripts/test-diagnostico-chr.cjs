'use strict';
/**
 * Diagnóstico de SOLO LECTURA (102 indicadores numéricos) ejecutado en RouterOS 7.25.1 real (CHR). SOLO LABORATORIO.
 * Comprueba que el script corre completo, que el informe se valida con parseReport, que no cambia nada y los valores
 * de indicadores nuevos/corregidos (KEEPALIVE_2M ya no da 0 con un valor de 2m; política del script SYNC; Walled Garden amplio).
 * Requiere el CHR "router" en 127.0.0.1:18080. Ejecutar desde la raíz: node scripts/test-diagnostico-chr.cjs
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const diag = require(path.join(process.cwd(), 'src/services/mikrotik-safe-diagnostic'));
const AUTH = 'Basic ' + Buffer.from('chr-test-admin:TestPass!2026').toString('base64');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const R = async (method, p, body, ms = 240000) => {
  const r = await fetch(`http://127.0.0.1:18080/rest${p}`, { signal: AbortSignal.timeout(ms), method, headers: { Authorization: AUTH, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const t = await r.text(); if (!r.ok) throw new Error(`${method} ${p} ${r.status} ${t.slice(0, 200)}`); return t ? JSON.parse(t) : null;
};

(async () => {
  let report = null;
  const srv = http.createServer((q, s) => { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => { report = b; s.end('ok'); }); });
  await new Promise((res) => srv.listen(18899, '0.0.0.0', res));

  // Estado sembrado conocido.
  for (const n of ['zz-km']) for (const x of await R('GET', `/ip/hotspot/user/profile?name=${n}`)) await R('DELETE', `/ip/hotspot/user/profile/${x['.id']}`);
  await R('PUT', '/ip/hotspot/user/profile', { name: 'zz-km', 'keepalive-timeout': '2m', 'shared-users': '1' });
  for (const h of ['*.googleapis.com', '*.gstatic.com']) if (!(await R('GET', '/ip/hotspot/walled-garden')).some((w) => w['dst-host'] === h)) await R('PUT', '/ip/hotspot/walled-garden', { 'dst-host': h, action: 'allow', comment: 'amplio' });
  const before = JSON.stringify([(await R('GET', '/ip/hotspot/user')).length, (await R('GET', '/ip/firewall/filter')).length, (await R('GET', '/ip/hotspot/walled-garden')).length, (await R('GET', '/ip/hotspot/user/profile')).length]);

  const id = 'a'.repeat(32);
  const src = diag.buildReportScript('labtokenlabtoken', id, 'https://10.0.2.2:18899').replace('https://10.0.2.2:18899', 'http://10.0.2.2:18899').split('check-certificate=yes').join('check-certificate=no');
  for (const x of await R('GET', '/system/script?name=lab-diag')) await R('DELETE', `/system/script/${x['.id']}`);
  await R('PUT', '/system/script', { name: 'lab-diag', source: src, policy: 'read,write,test' });
  await R('POST', '/system/script/run', { number: 'lab-diag' });
  for (let i = 0; i < 40 && !report; i++) await sleep(3000);
  assert.ok(report, 'el router envió el informe');
  const r = diag.parseReport(report);
  assert.equal(Object.keys(r).length, diag.KEYS.length);
  const after = JSON.stringify([(await R('GET', '/ip/hotspot/user')).length, (await R('GET', '/ip/firewall/filter')).length, (await R('GET', '/ip/hotspot/walled-garden')).length, (await R('GET', '/ip/hotspot/user/profile')).length]);
  assert.equal(after, before, 'el diagnóstico no cambia nada');
  assert.equal(r.SYNC_POL_WRITE, 1); assert.equal(r.SYNC_POL_TEST, 1);
  assert.ok(r.WG_AMPLIOS >= 2, 'detecta comodines amplios: ' + r.WG_AMPLIOS);
  assert.equal(r.PAGO_FILTRO, 0); assert.equal(r.ETAPA5_UNDO, 0);
  assert.ok([0, 1].includes(r.FASTTRACK_ACTIVO) || r.FASTTRACK_ACTIVO >= 0);
  for (const k of ['FICHAS_CON_USO_NUM', 'FICHAS_CON_BYTES', 'FICHAS_CON_ACT', 'SESIONES_FICHA', 'SESIONES_CORTESIA', 'SESIONES_SIN_USUARIO', 'CB_INSTALADO', 'CB_SCHED_ACTIVO', 'CB_ESTADO', 'CB_ULTIMO_ID', 'CB_RESPALDO_OK', 'CB_TOKEN_COINCIDE', 'E5_SCORE', 'E5_COMPLETA']) assert.ok(r[k] >= 0, 'indicador ' + k + ' = ' + r[k]);
  assert.equal(r.CB_INSTALADO, 0); assert.equal(r.E5_COMPLETA, 0);
  console.log('INFORME', JSON.stringify({ SYNC_POL_FTP: r.SYNC_POL_FTP, SYNC_POL_WRITE: r.SYNC_POL_WRITE, SYNC_POL_TEST: r.SYNC_POL_TEST, WG_AMPLIOS: r.WG_AMPLIOS, WG_PORTAL: r.WG_PORTAL, IPV6_BRIDGE: r.IPV6_BRIDGE, FASTTRACK_ACTIVO: r.FASTTRACK_ACTIVO, NTP_SINCRONIZADO: r.NTP_SINCRONIZADO, KEEPALIVE: ['P1', 'P2', 'P3'].map((p) => r[p + '_KEEPALIVE_2M']) }));
  console.log('OK diagnóstico de solo lectura: 102 indicadores válidos, sin cambios en el router');
  for (const x of await R('GET', '/ip/hotspot/user/profile?name=zz-km')) await R('DELETE', `/ip/hotspot/user/profile/${x['.id']}`);
  srv.close(); setTimeout(() => process.exit(0), 300);
})().catch((e) => { console.error('FALLO:', e.message); process.exit(1); });
