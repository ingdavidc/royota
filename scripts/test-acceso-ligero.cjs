'use strict';
// Filtro ligero del acceso de pago: qué se le envía al router, cuándo y cuándo no. No necesita Firestore ni router.
//   node scripts/test-acceso-ligero.cjs
const assert = require('node:assert/strict');
delete process.env.ENABLE_PAYMENT_ACCESS_LITE;
const lite = require('../src/services/mikrotik-lite-access');
const pa = require('../src/services/mikrotik-payment-access');
const health = require('../src/services/mikrotik-router-health');
const ok = (m) => console.log('OK', m);

const URL_ACK = 'https://example.test/api/mikrotik/sync/ack', TOK = 'token-de-prueba-32-caracteres-min!';
const MIN = 60_000, T0 = Date.UTC(2026, 11, 25, 14, 0, 0);
const REP = { free_hdd: 200 * 1024, v1_rules: 78, last_save_error: '' };
const CTX = { uptimeSec: 3600, calm: true };

/** Un decisor con el reporte al día y tres verificaciones seguidas que dicen que falta. */
function listo({ rep = REP, detail = 'complemento0', veces = 3 } = {}) {
  const a = lite.createLiteAccess({});
  let t = T0;
  for (let i = 0; i < veces; i++) { t += MIN; a.onAck('configuration', detail, t); }
  if (rep) a.observe(rep, t);
  return { a, t };
}

const balanced = (s) => ['{}', '[]', '()'].every(([x, y]) => s.split(x).length === s.split(y).length) && (s.match(/"/g) || []).length % 2 === 0;
const probe = pa.buildPaymentAccessProbe(URL_ACK, TOK), install = pa.buildLiteInstall(URL_ACK, TOK);

// 1) La verificación no escribe nada en el router.
assert.ok(balanced(probe));
assert.doesNotMatch(probe, /\b(add|set|move|remove|disable|enable)\b(?! royPf| checkoutState| royV6)/);
assert.ok(probe.indexOf('ROYOTA checkout filter v2') < probe.indexOf('ROYOTA checkout filter v1'), 'primero v2 y después el ligero');
for (const s of [probe, install]) {
  const m = /:local royDt \(\(\[:tonsec \[:timestamp\]\] \/ 1000000000\) - (\d{10})\)\n[^\n]*\$royDt > 100 \|\| \$royDt < \(0 - 100\)/.exec(s);
  assert.ok(m && Math.abs(Number(m[1]) - Date.now() / 1000) < 5, 'compara la hora del router con la del servidor');
}
assert.match(probe, /payment_access=" \. \$checkoutState \. "&pf=" \. \$royPf\)/);
ok('1. La verificación es de solo lectura: revisa el filtro v2 y, si no está, el ligero y la hora del router');

// 2) El complemento solo agrega; no borra, no toca otras reglas y comprueba al final.
assert.ok(balanced(install));
assert.doesNotMatch(install, /\bremove\b|(?<!tcp-)\breset\b|\breboot\b|\bdisable\b|\/file|\/system|\/interface \w+ set|\/ip (dhcp|dns|address|route|nat|service)/);
const escribe = install.match(/\/ip [a-z -]+? (?:add|set|move) [^}]*/g);
assert.ok(escribe.length >= 7);
for (const w of escribe) assert.match(w, /royota-checkout|ROYOTA checkout (lite|filter v1)/, `solo escribe lo suyo: ${w}`);
assert.equal((install.match(/filter add chain="royota-checkout-filter"/g) || []).length, 2, 'dos reglas nuevas');
for (const x of ['dst-port=80 content="_204" comment="ROYOTA checkout lite 1"', 'tls-host="www.google.com" comment="ROYOTA checkout lite 2"']) assert.ok(install.includes(x));
assert.ok(install.indexOf('!= 78') < install.indexOf(' add '), 'sin las 78 reglas de base se detiene antes de escribir');
assert.ok(install.indexOf('"repetidas"') < install.indexOf(' add '), 'con reglas repetidas se detiene antes de escribir');
assert.ok(install.lastIndexOf('checkoutState "ready"') > install.lastIndexOf(' add '), 'confirma solo después de comprobar');
assert.ok(!/payment_access=ready/.test(install));
assert.match(install, /src-address-list="royota-checkout"/, 'el enlace solo afecta a quien está en la cortesía');
ok('2. El complemento agrega el perfil, el enlace y dos reglas si faltan; no borra nada y confirma después de comprobar');

// 3) Se envía tras tres verificaciones seguidas, una por minuto.
{
  const a = lite.createLiteAccess({}); a.observe(REP, T0);
  a.onAck('configuration', 'complemento0', T0); a.onAck('configuration', 'complemento0', T0 + 1000); a.onAck('configuration', 'complemento0', T0 + 2000);
  assert.equal(a.due(CTX, T0 + 3000), false, 'tres respuestas del mismo momento cuentan como una');
  a.onAck('configuration', 'complemento0', T0 + MIN); assert.equal(a.due(CTX, T0 + MIN), false);
  a.onAck('configuration', 'complemento0', T0 + 2 * MIN); assert.equal(a.due(CTX, T0 + 2 * MIN), true);
  assert.equal(a.due(CTX, T0 + 3 * MIN), false, 'no lo repite en el minuto siguiente');
}
ok('3. Se envía una vez, después de tres verificaciones seguidas');

// 4) Cuándo no.
{
  const no = (motivo, cfg, ctx = {}, mas = 0) => {
    const { a, t } = listo(cfg); const c = { ...CTX, ...ctx };
    assert.match(a.waitReason(c, t + mas), motivo); assert.equal(a.due(c, t + mas), false); assert.equal(a._state.tries, 0);
  };
  no(/no falta/, { veces: 2 });
  no(/no falta/, { veces: 0 });
  no(/en curso/, {}, { calm: false });
  no(/arrancó hace poco/, {}, { uptimeSec: 599 });
  no(/arrancó hace poco/, {}, { uptimeSec: NaN });
  no(/arrancó hace poco/, {}, { uptimeSec: null });
  no(/reporte reciente/, { rep: null });
  no(/reporte reciente/, {}, {}, 21 * MIN);
  no(/reporte reciente/, { rep: { ...REP, free_hdd: null } });
  no(/poco espacio/, { rep: { ...REP, free_hdd: 149 * 1024 } });
  no(/no están completas/, { rep: { ...REP, v1_rules: 77 } });
  no(/no están completas/, { rep: { ...REP, v1_rules: 0 } });
  no(/no están completas/, { rep: { ...REP, v1_rules: null } });
  no(/no lo resuelve: reglas60/, { detail: 'reglas60' });
  no(/no lo resuelve: repetidas/, { detail: 'repetidas' });
  no(/no lo resuelve: reloj-3600/, { detail: 'reloj-3600' });
}
ok('4. No se envía con trabajo en curso, recién encendido, sin reporte, con poco espacio, sin las 78 reglas o con la hora mal');

// 5) Errores de guardado: hora de Colombia, dos horas de espera. Con el mismo lector que usa el reporte real.
{
  assert.equal(new Date(lite.errorAt('20261225073000')).toISOString(), '2026-12-25T12:30:00.000Z');
  for (const x of ['', null, undefined, '0', 'hola', '2026-12-25']) assert.equal(lite.errorAt(x), 0);
  const q = (lt) => health.parseStorageReport ? health.parseStorageReport({ f: '204800', t: '16777216', fr: '120', v1: '78', le: '1', lt }) : null;
  const leido = q('20261225073000');
  if (leido) assert.equal(lite.errorAt(leido.last_save_error), Date.UTC(2026, 11, 25, 12, 30));
  const hora = (ms) => new Date(ms - 5 * 3600_000).toISOString().replace(/\D/g, '').slice(0, 14);
  const con = (haceMin) => { const { a, t } = listo({ rep: { ...REP, last_save_error: hora(T0 + 3 * MIN - haceMin * MIN) } }); return a.waitReason(CTX, t); };
  assert.match(con(30), /errores de guardado/); assert.match(con(119), /errores de guardado/); assert.equal(con(121), '');
}
ok('5. Espera dos horas sin errores de guardado, con la hora del router en hora de Colombia');

// 6) Máximo tres envíos por arranque del servidor, separados 10 minutos; al quedar listo vuelve a contar.
{
  const a = lite.createLiteAccess({}); let t = T0, envios = [];
  for (let i = 0; i < 90; i++) { t += MIN; a.observe(REP, t); a.onAck('configuration', 'orden', t); if (a.due(CTX, t)) envios.push(i); }
  assert.equal(envios.length, 3); assert.ok(envios[1] - envios[0] >= 10 && envios[2] - envios[1] >= 10, String(envios));
  a.onAck('ready', 'ligero', t);
  for (let i = 0; i < 9; i++) { t += MIN; a.observe(REP, t); a.onAck('ready', 'ligero', t); assert.equal(a.due(CTX, t), false); }
  const antes = envios.length;
  for (let i = 0; i < 12; i++) { t += MIN; a.observe(REP, t); a.onAck('configuration', 'enlace0', t); if (a.due(CTX, t)) envios.push('otra'); }
  assert.equal(envios.length, antes + 1, 'si más adelante falta otra vez, se repone');
}
ok('6. Como máximo tres envíos cada 10 minutos; si queda listo y después falta algo, se vuelve a completar');

// 7) FastTrack, IPv6 o un estado desconocido no cuentan como "falta el complemento".
{
  const a = lite.createLiteAccess({}); let t = T0; a.observe(REP, t);
  for (const s of ['configuration', 'configuration', 'fasttrack', 'configuration', 'configuration', 'ipv6', 'configuration', 'configuration', 'ready', '', 'configuration', 'configuration']) { t += MIN; a.onAck(s, '', t); assert.equal(a.due(CTX, t), false, s); }
  assert.equal(pa.ackStage('configuration'), 'configuration'); assert.equal(pa.ackStage('otro'), ''); assert.equal(pa.ackStage(undefined), '');
}
ok('7. FastTrack, IPv6 o una respuesta desconocida reinician la cuenta');

// 8) El estado muestra qué falta y solo acepta textos cortos y simples.
{
  pa.acknowledgePaymentAccess('configuration', 'complemento1'); assert.deepEqual([pa.paymentAccessStatus().ready, pa.paymentAccessStatus().detail], [false, 'complemento1']);
  pa.acknowledgePaymentAccess('configuration', 'reloj-3600'); assert.equal(pa.paymentAccessStatus().detail, 'reloj-3600');
  pa.acknowledgePaymentAccess('configuration', '<script>'); assert.equal(pa.paymentAccessStatus().detail, '');
  pa.acknowledgePaymentAccess('ready', 'ligero'); assert.deepEqual([pa.paymentAccessStatus().ready, pa.paymentAccessStatus().detail], [true, 'ligero']);
  pa.acknowledgePaymentAccess('inventado', 'v2'); assert.equal(pa.paymentAccessStatus().detail, 'ligero', 'un estado desconocido no cambia nada');
}
ok('8. El estado público dice qué filtro está listo o qué falta');

// 9) Interruptor: apagado queda como antes de este cambio.
{
  process.env.ENABLE_PAYMENT_ACCESS_LITE = 'false';
  const { a, t } = listo(); assert.equal(a.waitReason(CTX, t), 'apagado'); assert.equal(a.due(CTX, t), false);
  const p = pa.buildPaymentAccessProbe(URL_ACK, TOK); assert.ok(balanced(p)); assert.doesNotMatch(p, /ROYOTA checkout (lite|filter v1)|royota-checkout-filter/);
  delete process.env.ENABLE_PAYMENT_ACCESS_LITE;
}
ok('9. ENABLE_PAYMENT_ACCESS_LITE=false lo apaga por completo');

// 10) El usuario de cortesía se crea con cualquiera de los dos filtros y nunca sin ninguno. La reversión también quita el ligero.
{
  const u = pa.buildCheckoutUser({ op_id: 'CHECKOUT_PABCDE12345', code: 'PABCDE12345', mac: 'AA:BB:CC:11:22:33', expires_at: new Date(Date.now() + 5 * MIN).toISOString() }, URL_ACK, TOK);
  if (u) { assert.ok(balanced(u)); assert.match(u, /\(comment="ROYOTA checkout filter v2" or comment="ROYOTA checkout filter v1"\) and !disabled\]\] = 0\) do=\{ :error "Checkout filter unavailable"/); }
  assert.ok(u, 'el guion del usuario de cortesía se genera');
  assert.match(pa.buildPaymentAccessRollback(URL_ACK, TOK), /comment~"\^ROYOTA checkout lite "/);
}
ok('10. La cortesía exige uno de los dos filtros y la reversión quita ambos');
console.log('OK test-acceso-ligero');
