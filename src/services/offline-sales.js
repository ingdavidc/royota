/**
 * src/services/offline-sales.js
 * ─────────────────────────────────────────────────────────────
 * Ventas hechas mientras la base de datos no responde (por ejemplo, con la cuota gratuita del día agotada).
 *
 * En ese caso la ficha se activa con la copia local del servidor y el cliente navega, pero Firestore no se entera.
 * Aquí se registra la ficha y su venta, con la hora real, cuando la base vuelve a responder. La copia local se borra
 * al reiniciar el servidor: por eso, al arrancar, la instancia nueva le pide a la que sigue atendiendo las fichas
 * usadas y registra las que falten. También avisa por WhatsApp cuando la base se detiene y cuando vuelve.
 */
'use strict';

const jwt = require('jsonwebtoken');
const config = require('../config');
const client = require('./firestore-client');
const store = require('./firestore-store');
const { getBogotaDateStr } = require('../utils/helpers');

const TICK_MS = 2 * 60_000;
const HANDOVER_LIMIT_MS = 10_000;
const RETRY_MS = 500;
const HANDOVER_MAX_AGE_MS = 72 * 3600_000;
const QUIET_FROM = 22, QUIET_TO = 7; // sin mensajes de madrugada

let _handover = null;
let _settling = null;
let _timer = null;
const _notice = { alerted: false, sales: 0, amount: 0 };

const pending = (db) => db.prepare('SELECT * FROM offline_activations ORDER BY activated_at').all();

/** Ficha usada y venta en una sola operación. No hace nada si Firestore ya la tiene usada, vencida o anulada. */
async function register(use, db) {
  const path = `vouchers/${encodeURIComponent(use.code)}`;
  const doc = await store.getDoc(`/${path}`);
  if (doc && doc.status !== 'available' && doc.status !== 'sold') return { sale: false, amount: 0 };
  const v = doc || db.prepare(`
    SELECT v.*, p.name AS plan_name, p.duration, p.speed_limit, p.price
    FROM vouchers v LEFT JOIN plans p ON v.plan_id = p.id WHERE v.code = ?
  `).get(use.code);
  if (!v) return { sale: false, amount: 0 };

  const plan = store.findPlanForVoucher(await store.getPlansLive({ db }), v);
  const planId = String(v.plan_id || plan?.id || '');
  const planName = String(v.plan_name || plan?.name || 'WiFi');
  const amount = Number(v.price ?? plan?.price ?? 0);
  const fields = {
    code: use.code,
    status: 'active', // si ya venció, la limpieza periódica la vence y la quita del router
    activated_at: use.activated_at,
    expires_at: use.expires_at || store.computeVoucherExpiryIso(use.activated_at, v.duration || plan?.duration || '1h'),
    is_sold: true,
    sold_at: (doc && doc.sold_at) || use.activated_at,
    plan_id: planId,
    plan_name: planName,
    duration: String(v.duration || plan?.duration || '1h'),
    speed_limit: String(v.speed_limit || plan?.speed_limit || '2M/3M'),
    price: amount,
    ...(use.mac ? { mac_address: use.mac } : {}),
  };
  const writes = [{
    update: { name: client.getDocumentResourceName(path), fields: client.toFirestoreFields(fields) },
    ...(doc ? { updateMask: { fieldPaths: Object.keys(fields) } } : {}),
    currentDocument: doc ? { updateTime: doc._updateTime } : { exists: false },
  }];
  const sale = doc ? doc.status === 'available' : Boolean(use.was_available);
  if (sale) {
    writes.push({
      update: {
        name: client.getDocumentResourceName(`sales/${encodeURIComponent(`SALE_PORTAL_${use.code}`)}`),
        fields: client.toFirestoreFields({
          voucher_id: use.code,
          voucher_code: use.code,
          plan_id: planId,
          plan_name: planName,
          amount,
          payment_method: 'activacion_portal',
          date: getBogotaDateStr(new Date(use.activated_at)),
          notes: 'Auto-facturación por activación en portal (registrada al volver la base de datos)',
          created_at: use.activated_at,
        }),
      },
      currentDocument: { exists: false },
    });
  }
  const res = await client.commitWrites(writes);
  if (!res.ok) throw Object.assign(new Error(`registro de ficha sin base: ${res.status}`), { status: res.status });
  return { sale, amount: sale ? amount : 0 };
}

/** Registra lo pendiente. Una ficha que falla queda para la próxima vuelta; si la base no responde, se detiene. */
function settle(db) {
  if (!_settling) {
    _settling = (async () => {
      const out = { sales: 0, amount: 0, pending: 0 };
      for (const use of pending(db)) {
        if (client.isFirestoreQuotaBackoffActive()) break;
        try {
          const r = await register(use, db);
          db.prepare('DELETE FROM offline_activations WHERE code = ?').run(use.code);
          if (r.sale) { out.sales += 1; out.amount += r.amount; }
        } catch (err) {
          console.warn('[VentasSinBase] queda pendiente:', err.message);
          if (!err.status || err.status === 429 || err.status >= 500) break;
        }
      }
      out.pending = pending(db).length;
      _notice.sales += out.sales;
      _notice.amount += out.amount;
      if (out.sales) console.log(`[VentasSinBase] ${out.sales} venta(s) registradas; pendientes: ${out.pending}`);
      return out;
    })().finally(() => { _settling = null; });
  }
  return _settling;
}

/** Fichas usadas según la instancia que todavía atiende la dirección pública; [] si no hay otra. Reintenta hasta agotar el tiempo. */
async function fetchUsedFromRunning(baseUrl, { limitMs = HANDOVER_LIMIT_MS } = {}) {
  const rows = [];
  if (!baseUrl) return rows;
  const until = Date.now() + limitMs;
  const token = jwt.sign({ username: 'traspaso', role: 'admin' }, config.jwt.secret, { expiresIn: '2m' });
  for (let page = 1, pages = 1; page <= pages && page <= 50;) {
    let problem;
    try {
      const res = await fetch(`${baseUrl}/api/vouchers?status=used_group&limit=200&page=${page}`, {
        headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(Math.max(1, until - Date.now())),
      });
      if (res.ok) {
        const data = await res.json();
        rows.push(...(data.vouchers || []));
        pages = Number(data.pages) || 1;
        page += 1;
        continue;
      }
      problem = `HTTP ${res.status}`;
      if (res.status < 500) { console.warn('[VentasSinBase] traspaso incompleto:', problem); break; }
    } catch (err) {
      problem = err.message;
    }
    if (Date.now() + RETRY_MS >= until) { console.warn('[VentasSinBase] traspaso incompleto:', problem); break; }
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
  return rows.map(({ code, activated_at, expires_at }) => ({ code, activated_at, expires_at })).filter((r) => r.code && r.activated_at);
}

/** Anota como pendientes las que la otra instancia dio por usadas y Firestore (copia recién leída) todavía ofrece. */
function adopt(db, rows, now = Date.now()) {
  const own = db.prepare('SELECT status FROM vouchers WHERE code = ?');
  const add = db.prepare('INSERT OR IGNORE INTO offline_activations (code, activated_at, expires_at, was_available) VALUES (?, ?, ?, ?)');
  const use = db.prepare(`
    UPDATE vouchers SET status = 'active', activated_at = ?, expires_at = ?, sold_at = COALESCE(sold_at, ?)
    WHERE code = ? AND status IN ('available', 'sold')
  `);
  let n = 0;
  db.transaction(() => {
    for (const r of rows) {
      const at = Date.parse(r.activated_at);
      if (!Number.isFinite(at) || now - at > HANDOVER_MAX_AGE_MS) continue;
      const mine = own.get(r.code); // una ficha borrada en el panel no se vuelve a crear
      if (!mine || (mine.status !== 'available' && mine.status !== 'sold')) continue;
      add.run(r.code, r.activated_at, r.expires_at || null, mine.status === 'available' ? 1 : 0);
      use.run(r.activated_at, r.expires_at || null, r.activated_at, r.code);
      n += 1;
    }
  })();
  if (n) console.log(`[VentasSinBase] ${n} ficha(s) recibidas de la instancia anterior`);
  return n;
}

const money = (n) => `$${Math.round(n).toLocaleString('es-CO')}`;

/** Un aviso cuando la base se detiene y otro cuando vuelve, con las ventas registradas. */
async function notify(db, { send, connected, now = new Date(), name = config.business?.name || 'WiFi ROYOTA' }) {
  const level = client.getFirestoreQuotaLevel();
  if (level >= 2 && !_notice.alerted) {
    if (!connected()) return 'espera-whatsapp';
    await send(`⚠️ *BASE DE DATOS EN PAUSA — ${name}*\n\nLa base de datos gratuita llegó a su límite de hoy. Vuelve sola en la madrugada.\n\n`
      + '• Las fichas en efectivo siguen funcionando y sus ventas se registran solas cuando vuelva.\n'
      + '• La compra en línea queda en pausa hasta entonces.\n\nMientras tanto, no reinicies el servidor en Render.');
    _notice.alerted = true;
    return 'pausa';
  }
  if (level > 0 || pending(db).length || (!_notice.alerted && !_notice.sales)) return 'nada';
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Bogota', hour: 'numeric', hourCycle: 'h23' }).format(now));
  if (hour >= QUIET_FROM || hour < QUIET_TO) return 'espera-la-manana';
  if (!connected()) return 'espera-whatsapp';
  const { alerted, sales, amount } = _notice;
  await send(`✅ *BASE DE DATOS AL DÍA — ${name}*\n\n`
    + (sales ? `Se registraron *${sales}* ${sales === 1 ? 'venta hecha' : 'ventas hechas'} durante la pausa, por *${money(amount)}*.` : 'No quedaron ventas por registrar.')
    + (alerted ? '\nLa compra en línea ya está disponible.' : ''));
  Object.assign(_notice, { alerted: false, sales: 0, amount: 0 });
  return 'vuelta';
}

async function tick(db, deps = {}) {
  if (_handover) {
    const rb = await store.ensureSqliteRebuilt(db);
    if (rb && rb.rebuilt !== false) { const rows = _handover; _handover = null; adopt(db, rows); }
  }
  if (pending(db).length) await settle(db);
  const bot = require('./whatsapp-bot');
  return notify(db, {
    send: (text) => bot.sendDirectWhatsAppMessage(config.watchdog.alertPhone, text),
    connected: () => Boolean(config.watchdog?.enabled && config.watchdog.alertPhone && bot.getBotStatus().status === 'connected'),
    ...deps,
  });
}

/** Antes de abrir el puerto: Render sigue enviando las peticiones a la instancia anterior hasta que esta responda. */
async function receiveHandover() {
  if (!client.hasServiceAccount()) return;
  const url = process.env.RENDER_EXTERNAL_URL || (process.env.RENDER ? 'https://royota-bot.onrender.com' : '');
  _handover = await fetchUsedFromRunning(url);
}

function startOfflineSales(db) {
  if (_timer || !client.hasServiceAccount()) return;
  const run = () => tick(db).catch((err) => console.warn('[VentasSinBase]', err.message));
  _timer = setInterval(run, TICK_MS);
  _timer.unref();
  run();
}

module.exports = { register, settle, pending, fetchUsedFromRunning, adopt, notify, tick, receiveHandover, startOfflineSales };
