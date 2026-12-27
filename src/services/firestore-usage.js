'use strict';
/**
 * Consumo diario de Firestore frente al límite gratuito, para el panel, con un aviso por WhatsApp antes de que se agote.
 * Los contadores viven en memoria y un reinicio los pone en cero: cada 15 minutos se guarda la suma del día y se retoma al arrancar.
 * Cuesta una lectura por arranque y unas 96 escrituras al día. No cuenta lo que lee el panel desde el navegador.
 * Lo retomado solo sirve para mostrar y avisar: no cambia cuándo el servidor pausa sus tareas (lowConsumptionMode).
 */
const metrics = require('./firestore-metrics');
const PATH = '/telemetry/firestore_usage';
const LIMITS = Object.freeze({ reads: 50000, writes: 20000, deletes: 20000 });
const KEYS = Object.keys(LIMITS);
const LEVELS = [85, 60];
const SAVE_MS = 15 * 60_000;
// La instancia anterior sigue viva unos segundos en cada publicación: se espera a que guarde su última suma.
const FIRST_MS = 2 * 60_000;

function createUsage({ snapshot = metrics.snapshot, load, save, send, connected = () => false, paused = () => false }) {
  let day = null, loaded = false, alerted = 0, running = null;
  let carried = { reads: 0, writes: 0, deletes: 0 };

  function summary(now = Date.now()) {
    const own = snapshot(now);
    if (day !== own.day) { if (day) { carried = { reads: 0, writes: 0, deletes: 0 }; alerted = 0; } day = own.day; }
    const total = Object.fromEntries(KEYS.map((k) => [k, own.total[k] + carried[k]]));
    const percent = Math.round(Math.max(...KEYS.map((k) => total[k] / LIMITS[k])) * 100);
    return { day, total, limits: LIMITS, percent, complete: loaded, errors429: own.total.errors429 };
  }

  async function step(now) {
    summary(now);
    if (paused()) return;
    if (!loaded) {
      const prev = await load();
      if (prev && prev.day === day) {
        for (const k of KEYS) carried[k] = Math.max(0, Number(prev[k]) || 0);
        alerted = Number(prev.alerted) || 0;
      }
      loaded = true;
    }
    const s = summary(now);
    const level = LEVELS.find((l) => s.percent >= l) || 0;
    if (level > alerted && connected()) {
      const n = (v) => v.toLocaleString('es-CO');
      await send(`⚠️ *Base de datos de ROYOTA*\nHoy va en el *${s.percent} %* del cupo gratis.\nLecturas: ${n(s.total.reads)} de ${n(LIMITS.reads)}\nEscrituras: ${n(s.total.writes)} de ${n(LIMITS.writes)}\n\nSi se agota, la compra en línea se detiene hasta la madrugada. Cierra el panel si no lo estás usando.`);
      alerted = level;
    }
    await save({ day: s.day, ...s.total, percent: s.percent, alerted, saved_at: new Date(now).toISOString() });
  }

  /** Una vuelta a la vez; nunca lanza: medir no debe afectar las ventas. */
  function tick(now = Date.now()) {
    if (!running) running = step(now).catch((err) => console.warn('[FirestoreUso]', err.code || err.message)).finally(() => { running = null; });
    return running;
  }
  return { summary, tick };
}

let _usage = null, _timer = null;
function shared() {
  if (_usage) return _usage;
  const store = require('./firestore-store'), client = require('./firestore-client'), config = require('../config');
  const bot = () => require('./whatsapp-bot');
  _usage = createUsage({
    load: () => store.getDoc(PATH),
    save: (data) => store.setDoc(PATH, data),
    send: (text) => bot().sendDirectWhatsAppMessage(config.watchdog.alertPhone, text),
    connected: () => Boolean(config.watchdog?.enabled && config.watchdog.alertPhone && bot().getBotStatus().status === 'connected'),
    paused: () => !client.hasServiceAccount() || client.isFirestoreQuotaBackoffActive(),
  });
  return _usage;
}

function startFirestoreUsage() {
  if (_timer) return;
  setTimeout(() => shared().tick(), FIRST_MS).unref();
  _timer = setInterval(() => shared().tick(), SAVE_MS);
  _timer.unref();
}
/** Al apagar: guarda la última suma, sin demorar el cierre. Si aún no retomó la anterior, no guarda para no pisarla. */
function flushFirestoreUsage() {
  if (!_usage || !_usage.summary().complete) return Promise.resolve();
  return Promise.race([_usage.tick(), new Promise((r) => { setTimeout(r, 1500); })]);
}

module.exports = { createUsage, startFirestoreUsage, flushFirestoreUsage, usageSummary: () => shared().summary(), LIMITS };
