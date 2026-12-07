'use strict';
/**
 * Tope GLOBAL de accesos de cortesía (defensa contra rotación de MAC). En memoria, sin costo: se reinicia con Render.
 * El límite por dispositivo (2/día por MAC, 3 minutos) sigue siendo la regla principal; esto solo acota el abuso masivo
 * cambiando de MAC (cada MAC nueva obtendría otras 2 ventanas de 3 minutos limitadas a Wompi/bancos).
 */
const BURST_MS = 10 * 60 * 1000;
const burstMax = () => Math.max(1, Number(process.env.COURTESY_BURST_MAX) || 12);   // aperturas por ventana de 10 min
const dailyMax = () => Math.max(1, Number(process.env.COURTESY_DAILY_MAX) || 150);   // aperturas por día (Bogotá)
let events = []; // { key, t, day }
const dayOf = (t) => new Date(t - 5 * 3600 * 1000).toISOString().slice(0, 10);

function prune(now) { events = events.filter((e) => e.day === dayOf(now)); }

/** ¿Se admite esta clave (mac+referencia)? Una clave ya admitida siempre se admite (sondeos repetidos no cuentan doble). */
function courtesyPeek(key, now = Date.now()) {
  prune(now);
  if (events.some((e) => e.key === key)) return { ok: true, known: true };
  if (events.length >= dailyMax()) return { ok: false, reason: 'COURTESY_DAILY_CAP' };
  if (events.filter((e) => now - e.t < BURST_MS).length >= burstMax()) return { ok: false, reason: 'COURTESY_BUSY' };
  return { ok: true, known: false };
}
function courtesyRecord(key, now = Date.now()) {
  prune(now);
  if (!events.some((e) => e.key === key)) events.push({ key, t: now, day: dayOf(now) });
}
function courtesyReset() { events = []; }
module.exports = { courtesyPeek, courtesyRecord, courtesyReset };
