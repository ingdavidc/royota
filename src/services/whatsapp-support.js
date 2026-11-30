'use strict';

const { createHash } = require('node:crypto');
const { getDb } = require('../database');
const { createDoc, getDoc, runQuery, setDoc } = require('./firestore-store');

const PORTAL = 'https://royota.dctelematica.com/';
const MINUTE = 60_000;
const PAUSE = 60 * MINUTE;
const sessions = new Map();
let nextCleanup = 0;

const menu = [
  '¡Bienvenido al WiFi del Balneario Río Royota! Soy el asistente de esta red. Escribe una opción:',
  '1. Conectar o solucionar un problema de WiFi',
  '2. Condiciones de las fichas y del servicio',
  '3. Casetas para comprar fichas WiFi',
  '4. Ya pagué y necesito mi ficha',
  '5. Registrar o consultar una PQRS del WiFi',
].join('\n');

const conditions = 'Tu ficha vence al terminar el tiempo del plan o a las 12:00 de la noche (hora de Colombia), lo que ocurra primero. Tienes un intento diario de pago en línea por dispositivo. Si el pago quedó confirmado, puedes pedir ayuda para recuperar esa compra sin iniciar otro pago. Las fichas en efectivo se compran en las casetas autorizadas.';
const connectionHelp = 'Conéctate a la red WiFi de Río Royota y abre el portal. En «Activar Ficha de Internet» escribe el código tal como aparece en tu ficha y toca «Conectar al Internet». Si la ficha ya se activó y aún está vigente, vuelve a conectarte a la misma red. Si sigue fallando, escribe RECLAMO y cuéntanos qué aviso ves.';
const paymentHelp = `Abre ${PORTAL} y toca «Consultar mi pago» si aparece. Si no encuentras el pago, escribe RECUPERAR para abrir un caso. Ten a mano la fecha y el identificador de la transacción. Evita hacer otro pago por la misma compra mientras se revisa.`;
const statusLabels = { pending: 'Pendiente de revisión', in_progress: 'En revisión', resolved: 'Resuelto' };

function normalize(text) {
  return text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
}

function senderKey(jid, phone) {
  const identity = phone ? `phone:${phone}` : jid.replace(/:\d+@/, '@');
  return createHash('sha256').update(identity).digest('hex');
}

function isPaused(key, now = Date.now()) {
  const block = getDb().prepare('SELECT blocked_until FROM whatsapp_support_blocks WHERE sender_key = ?').get(key);
  return Boolean(block && block.blocked_until > now);
}

function savePause(key, until) {
  getDb().prepare(`
    INSERT INTO whatsapp_support_blocks (sender_key, blocked_until) VALUES (?, ?)
    ON CONFLICT(sender_key) DO UPDATE SET blocked_until = excluded.blocked_until
    WHERE whatsapp_support_blocks.blocked_until < excluded.blocked_until
  `).run(key, until);
}

async function restoreSupportBlocks() {
  try {
    const active = await runQuery({
      from: [{ collectionId: 'whatsapp_support_blocks' }],
      where: { fieldFilter: {
        field: { fieldPath: 'blocked_until' },
        op: 'GREATER_THAN',
        value: { integerValue: String(Date.now()) },
      } },
    });
    for (const block of active) savePause(block._id, block.blocked_until);
  } catch (err) {
    console.warn('[WhatsApp WiFi] No se pudieron restaurar las pausas sincronizadas:', err.code || err.status || err.name);
  }
}

async function acceptMessage(key, id, signature, now) {
  const db = getDb();
  if (now >= nextCleanup) {
    nextCleanup = now + MINUTE;
    db.prepare('DELETE FROM whatsapp_support_blocks WHERE blocked_until <= ?').run(now);
    for (const [sender, state] of sessions) {
      if (now - state.lastSeen >= 5 * MINUTE) sessions.delete(sender);
    }
  }

  if (isPaused(key, now)) return null;
  let state = sessions.get(key);
  if (!state) {
    state = { lastSeen: now, recent: new Map(), draft: null };
    sessions.set(key, state);
  }
  for (const [messageId, entry] of state.recent) {
    if (now - entry.time >= MINUTE) state.recent.delete(messageId);
  }
  if (state.recent.has(id)) return null;
  state.lastSeen = now;
  state.recent.set(id, { time: now, signature });

  const repetitions = signature && [...state.recent.values()]
    .filter((entry) => now - entry.time < 30_000 && entry.signature === signature).length;
  if (state.recent.size >= 18 || repetitions >= 5) {
    const blockedUntil = now + PAUSE;
    savePause(key, blockedUntil);
    sessions.delete(key);
    await setDoc(`/whatsapp_support_blocks/${key}`, { blocked_until: blockedUntil }).catch((err) => {
      console.warn('[WhatsApp WiFi] No se pudo sincronizar una pausa:', err.code || err.status || err.name);
    });
    return null;
  }
  return state;
}

async function saveCase(context, type, description) {
  const suffix = createHash('sha256').update(`${context.key}:${context.id}`).digest('hex').slice(0, 20).toUpperCase();
  const radicado = `PQRS-${suffix}`;
  const phone = context.phone || context.jid.split('@')[0].split(':')[0];
  try {
    await createDoc('complaints', {
      radicado,
      phone,
      jid: context.jid,
      client_name: context.name.slice(0, 80),
      category: type,
      message: (type === 'wifi_payment' ? 'Pago anterior de WiFi: ' : 'Soporte WiFi: ') + description,
      status: 'pending',
      admin_notes: '',
      created_at: new Date().toISOString(),
    }, radicado);
  } catch (err) {
    if (err.code !== 'PRECONDITION_FAILED' || !await getDoc(`/complaints/${radicado}`)) throw err;
  }
  return `Tu solicitud del WiFi quedó registrada con el radicado *${radicado}*. Para ver el estado desde este WhatsApp, escribe ESTADO ${radicado}.`;
}

async function getCaseStatus(radicado, { jid, phone }) {
  const matchesSender = (record) => record.jid === jid || (phone && record.phone === phone);
  const record = await getDoc(`/complaints/${radicado}`);
  if (record && matchesSender(record)) return statusLabels[record.status];

  if (!/^PQRS-\d{1,10}$/.test(radicado)) return null;
  const records = await runQuery({
    from: [{ collectionId: 'complaints' }],
    where: { fieldFilter: { field: { fieldPath: 'radicado' }, op: 'EQUAL', value: { stringValue: radicado } } },
  });
  const ownCases = records.filter(matchesSender);
  return ownCases.length === 1 ? statusLabels[ownCases[0].status] : null;
}

async function handleWifiMessage({ id, jid, phone, name, text, getKiosks, reply }) {
  const cleanText = (text || '').trim();
  const normalized = normalize(cleanText);
  const command = normalized.replace(/^[¿¡]+|[?!.,]+$/g, '');
  const key = senderKey(jid, phone);
  const now = Date.now();
  const signature = normalized.replace(/\s+/g, ' ').slice(0, 500);
  const state = await acceptMessage(key, id, signature, now);
  if (!state) return;

  const respond = async (message) => {
    if (!isPaused(key)) await reply(message);
  };
  const context = { key, id, jid, phone, name };

  if (!command) {
    return respond('Para ayudarte con el WiFi, escribe MENU. Si vas a reportar un problema, describe por texto el aviso que ves.');
  }
  if (/^(menu|hola|buenas|buenos dias|buenas tardes|buenas noches|cancelar)$/.test(command)) {
    state.draft = null;
    return respond(menu);
  }

  const status = command.match(/^(?:estado(?:\s+de)?\s+#?)?(pqrs-[a-f\d]{4,20})$/);
  if (status) {
    const radicado = status[1].toUpperCase();
    try {
      const label = await getCaseStatus(radicado, context);
      return respond(label ? `*${radicado}* · ${label}.` : 'No encontré ese radicado para este WhatsApp. Revisa el número que recibiste o escribe RECLAMO para pedir ayuda.');
    } catch (err) {
      console.error('[WhatsApp WiFi] No se pudo consultar una PQRS:', err.code || err.status || err.name);
      return respond('La consulta de reclamos está temporalmente ocupada. Intenta con el mismo radicado en un momento.');
    }
  }

  const complaint = cleanText.match(/^reclamo\s*[:\-]\s*(.+)$/is);
  let type = complaint ? 'wifi_support' : '';
  let description = complaint?.[1]?.trim() || '';
  if (/^(recuperar|reclamo)$/.test(command)) {
    state.draft = { type: command === 'recuperar' ? 'wifi_payment' : 'wifi_support', until: now + 5 * MINUTE };
    return respond(command === 'recuperar'
      ? 'Escribe en un mensaje la fecha y el identificador de la transacción que aparece en tu comprobante. Evita incluir contraseñas, códigos bancarios, datos de tarjeta o fotos. Escribe MENU para volver.'
      : 'Describe en un mensaje el problema con el WiFi de Río Royota y señala si tu ficha es de caseta o de pago en línea. Evita incluir el PIN de la ficha. Escribe MENU para volver.');
  }

  if (/^[1-5]$/.test(command)) state.draft = null;
  if (state.draft?.until > now) {
    type = state.draft.type;
    description = cleanText;
  }
  if (type) {
    if (description.length < 8 || description.length > 800) {
      return respond('Describe tu caso del WiFi en un solo mensaje de entre 8 y 800 caracteres. Escribe MENU para volver.');
    }
    const draft = state.draft;
    state.draft = null;
    try {
      return respond(await saveCase(context, type, description));
    } catch (err) {
      state.draft ||= draft;
      console.error('[WhatsApp WiFi] No se pudo guardar una PQRS:', err.code || err.status || err.name);
      return respond('El caso aún no se pudo registrar. Vuelve a enviar el mismo mensaje en un momento.');
    }
  }

  if (command === '1' || /\b(?:activar ficha|como (?:me )?conecto|no conecta|no navega|no tengo internet|soporte wifi|ayuda con mi ficha wifi|wifi (?:lento|no funciona))\b/.test(command)) return respond(connectionHelp);
  if (/^(?:2|condiciones(?: del servicio)?|vigencia|vencimiento)$/.test(command) ||
    (/\b(?:wifi|ficha|plan)\b/.test(command) && /\b(?:condiciones|vigencia|vence|vencimiento|duracion|dura)\b/.test(command))) {
    return respond(conditions);
  }
  if (command === '3' || /\b(?:casetas?|puntos? de venta|pago en efectivo)\b/.test(command)) return respond(`*Casetas autorizadas de fichas WiFi*\n${await getKiosks()}`);
  if (command === '4' || /\b(?:ya pague|pague .*ficha|consultar (?:mi |el )?pago|pago (?:anterior|pendiente|confirmado)|me cobraron|comprobante)\b/.test(command)) return respond(paymentHelp);
  if (command === '5' || /^(?:estado|pqrs)$/.test(command) || /\b(?:quejas?|reclamos?|radicado)\b/.test(command)) {
    return respond('Para registrar un problema del WiFi, escribe RECLAMO. Para ver el estado de un caso, escribe ESTADO y el radicado que recibiste.');
  }
  if (/^(?:planes?|precios?|comprar ficha|pago en linea)$/.test(command)) return respond(`Consulta los planes y paga en el portal del WiFi ${PORTAL}. Para ver dónde comprar en efectivo, escribe CASETAS.`);
  return respond('Este canal atiende únicamente el WiFi de Río Royota. Escribe MENU para ver cómo podemos ayudarte.');
}

module.exports = { handleWifiMessage, isPaused, restoreSupportBlocks, senderKey };
