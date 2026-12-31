'use strict';
// Clima del portal: textos, consultas al servicio y qué pasa cuando falla. Uso: node scripts/test-clima.cjs
const assert = require('node:assert/strict');
const { createWeather, summarize, URL_MET } = require('../src/services/weather');
const ok = (m) => console.log('OK', m), H = 3600_000, INI = Date.parse('2026-12-31T05:00:00Z'); // medianoche en Colombia
// cielo: función que recibe la hora local (0 a 47) y devuelve [símbolo, mm, grados]
const doc = (cielo) => ({ properties: { timeseries: Array.from({ length: 48 }, (_, i) => { const [s, mm, t] = cielo(i); return { time: new Date(INI + i * H).toISOString(), data: { instant: { details: { air_temperature: t } }, next_1_hours: { summary: { symbol_code: s }, details: { precipitation_amount: mm } } } }; }) } });
const a = (h, cielo) => summarize(doc(cielo), INI + h * H + 60_000);
(async () => {
  const sol = () => ['clearsky_day', 0, 31.4];
  assert.deepEqual(a(10, sol), { temp: 31, scene: 'sol', label: 'Soleado', next: 'Sin lluvia el resto del día' });
  assert.deepEqual(a(20, sol), { temp: 31, scene: 'luna', label: 'Noche despejada', next: 'Mañana: soleado, 31°' });
  assert.equal(a(20, (i) => (i >= 24 ? ['heavyrain', 3, 26] : ['fair_night', 0, 22])).next, 'Mañana: con lluvia, 26°');
  assert.equal(a(10, (i) => (i === 16 ? ['rainshowers_day', 1, 27] : ['partlycloudy_day', 0, 29])).next, 'Posible lluvia: 4 p. m.');
  assert.equal(a(10, (i) => (i === 16 ? ['lightrain', 0.1, 27] : ['partlycloudy_day', 0, 29])).next, 'Sin lluvia el resto del día', 'unas gotas no cuentan');
  const llueve = (hasta) => (i) => (i < hasta ? ['rain', 0.8, 24] : ['cloudy', 0, 26]);
  assert.deepEqual([a(10, llueve(13)).next, a(10, llueve(15)).next, a(10, llueve(40)).next, a(10, llueve(13)).label], ['Escampa hacia la 1 p. m.', 'Escampa hacia las 3 p. m.', 'Seguirá por varias horas', 'Lluvia']);
  assert.deepEqual([a(10, () => ['heavyrain', 4, 23]).label, a(10, () => ['lightrain', 0.3, 23]).label, a(10, () => ['lightrain', 0.1, 23]).scene, a(10, () => ['rainandthunder', 2, 23]).scene, a(5, () => ['fog', 0, 20]).scene, a(3, () => ['partlycloudy_night', 0, 20]).scene, a(9, () => ['simbolo_nuevo', 0, 20]).scene], ['Lluvia fuerte', 'Lluvia ligera', 'nublado', 'tormenta', 'niebla', 'luna parcial', 'nublado']);
  for (let h = 0; h < 48; h++) for (const c of [sol, llueve(30), (i) => (i % 5 ? ['cloudy', 0, 25] : ['rain', 1, 25])]) { const w = a(h, c); assert.ok(w.next && w.next.length <= 28, `${h}: ${w.next}`); }
  assert.equal(summarize(doc(sol), INI + 60 * H), null); assert.equal(summarize({}), null); assert.equal(summarize(null), null);
  ok('1. Textos y dibujos según la hora y el pronóstico');

  let t = INI + 8 * H, modo = 'bien', pedidos = [];
  const request = async (url, o) => { pedidos.push(o.headers); assert.equal(url, URL_MET); if (modo === 'cae') throw new Error('sin red'); if (modo === '403') return new Response('', { status: 403 }); if (modo === 'raro') return new Response('{}', { status: 200 }); if (o.headers['If-Modified-Since']) return new Response(null, { status: 304 }); return new Response(JSON.stringify(doc(sol)), { headers: { 'last-modified': 'Thu, 31 Dec 2026 11:57:30 GMT', expires: new Date(t + H / 2).toUTCString() } }); };
  let clima = createWeather({ request, clock: () => t });
  const juntos = await Promise.all(Array.from({ length: 50 }, () => clima())); assert.ok(juntos.every((w) => w.temp === 31)); assert.equal(pedidos.length, 1, '50 celulares, una consulta');
  assert.match(pedidos[0]['User-Agent'], /https:\/\/royota\.dctelematica\.com/); for (let i = 0; i < 24 * 60; i++) { t += 60_000; await clima(); } assert.ok(pedidos.length <= 9, `${pedidos.length} consultas en un día`); assert.ok(pedidos[1]['If-Modified-Since']);
  ok(`2. ${pedidos.length} consultas al día, aunque abran el portal todo el tiempo`);
  const log = console.warn; console.warn = () => {}; modo = 'cae'; pedidos = []; for (let i = 0; i < 17; i++) { t += H; if (i < 12) assert.ok(await clima(), 'usa el último pronóstico'); else await clima(); } t += 4 * H; assert.equal(await clima(), null, 'viejo: no se muestra');
  for (modo of ['cae', '403', 'raro']) { clima = createWeather({ request, clock: () => t }); pedidos = []; assert.equal(await clima(), null); assert.equal(await clima(), null); assert.equal(pedidos.length, 1, 'no insiste'); }
  clima = createWeather({ request: () => new Promise(() => {}), clock: () => t }); const t0 = Date.now(), vivo = setTimeout(() => {}, 9000); assert.equal(await clima(), null); assert.ok(Date.now() - t0 < 5000, 'no deja esperando al celular'); clearTimeout(vivo);
  process.env.ENABLE_WEATHER = 'false'; pedidos = []; assert.equal(await createWeather({ request, clock: () => t })(), null); assert.equal(pedidos.length, 0); console.warn = log;
  ok('3. Si el servicio falla, tarda o se apaga, el portal queda como siempre');
  console.log('PRUEBA COMPLETA: clima'); process.exit(0);
})().catch((e) => { console.error('FALLO', e); process.exit(1); });
