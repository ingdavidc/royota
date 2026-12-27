'use strict';

const history = require('../../public/js/sales-history');
const MAX_SALES = 500;
const HALF_HOUR = 30 * 60000;
const HOUR = 3600000;
const MESSAGES = { ready: 'encolado', limited: 'volumen fuera del límite diario' };
const clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Bogota', hour: '2-digit', hourCycle: 'h23' });
const money = { format: function (n) { n = Math.round(Number(n) || 0); return (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('es-CO'); } };

function reportDay(now) {
  const today = history.diaBogota(now);
  return new Date(Date.parse(today + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
}

function messageFor(day, rows) {
  const totals = Object.fromEntries(Object.keys(history.CANALES).map((key) => [key, { count: 0, amount: 0 }]));
  for (const sale of rows) {
    if (!sale || history.diaDeVenta(sale) !== day) continue;
    const amount = Number(sale.amount);
    if (!Number.isFinite(amount)) throw new Error('INVALID_SALE');
    const bucket = totals[history.canalDeVenta(sale)];
    bucket.count++;
    bucket.amount += amount;
  }
  const total = Object.values(totals).reduce((sum, entry) => ({
    count: sum.count + entry.count,
    amount: sum.amount + entry.amount,
  }), { count: 0, amount: 0 });
  return [
    '*ROYOTA WiFi | Ventas del ' + day + '*',
    'Total: ' + total.count + ' ventas · ' + money.format(total.amount),
    ...Object.entries(totals).filter(([key, entry]) => key !== 'pruebas' || entry.count).map(([key, entry]) => history.CANALES[key] + ': ' + entry.count + ' · ' + money.format(entry.amount)),
  ].join('\n');
}

function where(key, op, value) {
  return { fieldFilter: { field: { fieldPath: key }, op, value } };
}

function timeRange(day, fieldType) {
  const start = new Date(day + 'T05:00:00Z');
  const end = new Date(start.getTime() + 86400000);
  return {
    compositeFilter: {
      op: 'AND',
      filters: [
        where('created_at', 'GREATER_THAN_OR_EQUAL', { [fieldType]: start.toISOString() }),
        where('created_at', 'LESS_THAN', { [fieldType]: end.toISOString() }),
      ],
    },
  };
}

async function enqueueDaily({ now, target, store, maximum = MAX_SALES }) {
  const day = reportDay(now);
  const id = 'DAILY_ROYOTA_' + day;
  if (await store.getDoc('/whatsapp_outbox/' + id)) return 'duplicate';
  const options = {
    from: [{ collectionId: 'sales' }],
    select: { fields: ['date', 'created_at', 'amount', 'payment_method', 'seller_id'].map((fieldPath) => ({ fieldPath })) },
    limit: maximum + 1,
  };
  const documents = new Map();
  for (const filter of [where('date', 'EQUAL', { stringValue: day }), timeRange(day, 'stringValue'), timeRange(day, 'timestampValue')]) {
    const rows = await store.runQuery({ ...options, where: filter });
    if (!Array.isArray(rows)) throw new Error('SALES_UNAVAILABLE');
    if (rows.length > maximum) return 'limited';
    for (const row of rows) {
      if (!row?._id) throw new Error('SALES_UNAVAILABLE');
      if (history.diaDeVenta(row) === day) documents.set(row._id, row);
    }
    if (documents.size > maximum) return 'limited';
  }
  try {
    await store.createDoc('whatsapp_outbox', {
      kind: 'daily_report',
      target,
      message: messageFor(day, documents.values()),
      sent: false,
      attempts: 0,
      created_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 12 * HOUR).toISOString(),
    }, id);
    return 'ready';
  } catch (error) {
    if (error.code === 'PRECONDITION_FAILED' || error.status === 409) return 'duplicate';
    throw error;
  }
}

let timer;
function startWhatsAppDailyReport() {
  if (timer || process.env.WHATSAPP_DAILY_REPORT_ENABLED !== '1') return;
  const { normalizeCoPhone } = require('./whatsapp-ficha');
  const target = normalizeCoPhone(process.env.WHATSAPP_DAILY_REPORT_TO);
  if (!target) {
    console.warn('[Informe diario] Destinatario administrativo sin configurar.');
    return;
  }
  const { hasServiceAccount, isFirestoreBackgroundPaused } = require('./firestore-client');
  const store = require('./firestore-store');
  if (!hasServiceAccount()) {
    console.warn('[Informe diario] Firestore no está disponible.');
    return;
  }

  let active = false;
  let done = '';
  async function tick() {
    const now = new Date();
    const hour = Number(clock.format(now));
    const day = reportDay(now);
    if (hour < 7 || day === done || active || isFirestoreBackgroundPaused()) return;
    active = true;
    try {
      const status = await enqueueDaily({ now, target, store });
      done = day;
      if (MESSAGES[status]) console.info('[Informe diario] ' + day + ': ' + MESSAGES[status]);
    } catch (error) {
      console.warn('[Informe diario] Pendiente de reintento. ' + (error.status === 429 ? 'Cuota de Firestore.' : 'Lectura o encolado no confirmado.'));
    } finally {
      active = false;
    }
  }

  timer = setInterval(tick, HALF_HOUR);
  timer.unref();
  void tick();
}

module.exports = { reportDay, messageFor, enqueueDaily, startWhatsAppDailyReport };
