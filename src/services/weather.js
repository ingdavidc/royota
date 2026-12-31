'use strict';
/**
 * Clima del balneario para el portal cautivo.
 *
 * El servidor consulta el pronóstico por horas de MET Norway (gratis también para negocios, CC BY 4.0) y lo guarda en memoria: los celulares
 * sin ficha solo hablan con este servidor. Consulta como máximo cada 3 horas y solo si alguien abre el portal; no usa la base de datos.
 * Si falla o el dato es viejo, el portal se ve igual que siempre, sin el clima. ENABLE_WEATHER=false lo apaga.
 */
const URL_MET = 'https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=6.9934&lon=-72.0024';
const AGENT = 'royota-portal/1.0 https://royota.dctelematica.com'; // sus condiciones exigen identificar el sitio que consulta
const HOUR = 3600_000, FRESH_MS = 3 * HOUR, STALE_MS = 18 * HOUR, RETRY_MS = 10 * 60_000, WAIT_MS = 4000, OFFSET_MS = 5 * HOUR;
const RAIN_MM = 0.2;

const enabled = () => String(process.env.ENABLE_WEATHER || 'true').toLowerCase() !== 'false';
const local = (ms) => new Date(ms - OFFSET_MS);
const hourText = (h) => `${h % 12 || 12} ${h < 12 ? 'a. m.' : 'p. m.'}`;

/** Una hora del pronóstico, reducida a lo que se dibuja. */
function readHour(entry) {
  const at = Date.parse(entry?.time), d = entry?.data, n = d?.next_1_hours, temp = d?.instant?.details?.air_temperature;
  const symbol = String(n?.summary?.symbol_code || '').replace(/_(day|night|polartwilight)$/, '');
  if (!at || !symbol || typeof temp !== 'number') return null;
  const mm = Number(n.details?.precipitation_amount) || 0;
  const kind = /thunder/.test(symbol) ? 'tormenta' : /rain|sleet|snow/.test(symbol) ? 'lluvia'
    : { clearsky: 'despejado', fair: 'casi', partlycloudy: 'parcial', fog: 'niebla' }[symbol] || 'nublado';
  return { at, hour: local(at).getUTCHours(), day: local(at).toISOString().slice(0, 10), temp, mm, kind, heavy: /heavy/.test(symbol), wet: kind === 'tormenta' || (kind === 'lluvia' && mm >= RAIN_MM) };
}

function outlook(hours, now) {
  const next = hours.filter((h) => h.at > now);
  const cur = hours.filter((h) => h.at <= now).pop();
  if (cur.wet) {
    const i = next.slice(0, 12).findIndex((h, k) => !h.wet && next[k + 1] && !next[k + 1].wet);
    return i < 0 ? 'Seguirá por varias horas' : `Escampa hacia las ${hourText(next[i].hour)}`.replace('las 1 ', 'la 1 ');
  }
  const wet = next.find((h) => h.day === cur.day && h.wet);
  if (wet) return `Posible lluvia: ${hourText(wet.hour)}`;
  if (cur.hour < 17) return 'Sin lluvia el resto del día';
  const day = hours.filter((h) => h.day > cur.day && h.hour >= 7 && h.hour <= 18), first = day.filter((h) => h.day === day[0].day);
  if (first.length < 8) return 'Sin lluvia esta noche';
  const count = (f) => first.filter(f).length;
  const sky = count((h) => h.wet) >= 3 ? 'con lluvia' : count((h) => ['despejado', 'casi', 'parcial'].includes(h.kind)) >= 6 ? 'soleado' : 'nublado';
  return `Mañana: ${sky}, ${Math.round(Math.max(...first.map((h) => h.temp)))}°`;
}

/** Lo que muestra el portal en este momento; null si el pronóstico no cubre esta hora. */
function summarize(doc, now = Date.now()) {
  const hours = (doc?.properties?.timeseries || []).map(readHour).filter(Boolean);
  const cur = hours.filter((h) => h.at <= now && now - h.at < HOUR).pop();
  if (!cur) return null;
  const night = cur.hour >= 18 || cur.hour < 6;
  const soft = cur.kind === 'lluvia' && !cur.wet; // unas gotas: se muestra como nublado
  const kind = soft ? 'nublado' : cur.kind;
  const scene = { despejado: night ? 'luna' : 'sol', casi: night ? 'luna' : 'sol', parcial: night ? 'luna parcial' : 'sol parcial' }[kind] || kind;
  const label = { despejado: night ? 'Noche despejada' : 'Soleado', casi: night ? 'Noche despejada' : 'Mayormente soleado', parcial: 'Parcialmente nublado', nublado: 'Nublado', niebla: 'Niebla', tormenta: 'Tormenta eléctrica', lluvia: cur.heavy ? 'Lluvia fuerte' : cur.mm < 0.5 ? 'Lluvia ligera' : 'Lluvia' }[kind];
  return { temp: Math.round(cur.temp), scene, label, next: outlook(hours, now) };
}

function createWeather({ request = fetch, clock = Date.now } = {}) {
  let doc = null, gotAt = 0, modified = '', triedAt = -Infinity, expires = 0, running = null;
  async function refresh() {
    const r = await request(URL_MET, { headers: { 'User-Agent': AGENT, Accept: 'application/json', ...(modified ? { 'If-Modified-Since': modified } : {}) }, signal: AbortSignal.timeout(15_000) });
    if (r.status !== 304) {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const body = await r.json();
      if (!Array.isArray(body?.properties?.timeseries)) throw new Error('respuesta inesperada');
      doc = body; modified = r.headers.get('last-modified') || '';
    }
    gotAt = clock(); expires = Date.parse(r.headers.get('expires') || '') || 0;
  }
  return async function current() {
    const now = clock();
    if (!enabled()) return null;
    if (!running && now - triedAt >= RETRY_MS && (!doc || (now - gotAt >= FRESH_MS && now >= expires))) {
      triedAt = now;
      running = refresh().catch((e) => console.warn('[Clima]', e.message)).finally(() => { running = null; });
    }
    if (!doc && running) await Promise.race([running, new Promise((r) => { setTimeout(r, WAIT_MS).unref(); })]);
    return doc && clock() - gotAt < STALE_MS ? summarize(doc, clock()) : null;
  };
}

module.exports = { createWeather, summarize, URL_MET };
