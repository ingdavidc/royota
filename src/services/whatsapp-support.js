'use strict';

const { createHash } = require('node:crypto');
const { createDoc, getDoc, runQuery } = require('./firestore-store');
const { interpretWifiMessage } = require('./gemini-support');
const { recoverFichaReply, RECOVERY_INTENT } = require('./whatsapp-ficha');

const portal = 'https://royota.dctelematica.com/';
const scopeReply = 'Con gusto te ayudo con el WiFi de Río Royota. ¿Qué necesitas saber sobre tu conexión, una ficha o un pago?';
const welcome = '¡Hola! Qué gusto saludarte. Soy el asistente del WiFi de Río Royota. Cuéntame, ¿en qué te puedo ayudar?';
const conditions = 'La ficha vence al terminar el tiempo del plan o a medianoche de Colombia, lo que ocurra primero. Hay hasta dos intentos de pago en línea por dispositivo cada día. Los intentos se renuevan a medianoche.';
const connectionHelp = 'Conéctate al WiFi de Río Royota y escribe el código de tu ficha en el portal. Si ya habías conectado y la ficha sigue vigente, puedes volver a entrar a la misma red.';
const purchasePolicy = 'Temporalmente, puedes adquirir tus fichas de internet en las casetas autorizadas del balneario.';
const paymentHelp = `${purchasePolicy} Para una compra anterior, abre ${portal} y usa «Consultar mi pago» si aparece. Si la compra sigue pendiente o ya no aparece, el personal puede revisar la transacción original. Evita repetir el pago mientras se revisa.`;
const statusLabels = { pending: 'pendiente de revisión', in_progress: 'en revisión', resolved: 'resuelto' };
const serviceTerms = /\b(?:wifi|wi-fi|fichas?|internet|pag(?:o|os|ar|ue)|cobr(?:o|aron)|navega\w*|portal|casetas?|conexion|senal|red|planes?|pse)\b/;
const hypothetical = /\b(?:que (?:hago|pasaria) si|en caso de que|supongamos que)\b/;
const conversations = new Map();
const historyLifetime = 15 * 60_000;
let cleanHistoryAt = 0;

function normalize(text = '') {
  return text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
}

function redact(text) {
  return text.slice(0, 1200)
    .replace(/https?:\/\/\S+|\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, '[dato omitido]')
    .replace(/\bPQRS-[\da-f]{4,20}\b/gi, '[radicado]')
    .replace(/\b\d(?:[ -]?\d){7,}\b/g, '[dato omitido]')
    .replace(/\b((?:pin|clave|contrase[ñn]a|c[oó]digo|referencia|transacci[oó]n|cus|cc|cvv)\s*[:#=]?\s*)(?=[\w-]*\d)[\w-]{3,}\b/gi, '$1[dato omitido]');
}

function getConversation(key) {
  const now = Date.now();
  if (now >= cleanHistoryAt) {
    cleanHistoryAt = now + 60_000;
    for (const [sender, conversation] of conversations) {
      if (now >= conversation.until) conversations.delete(sender);
    }
  }
  let conversation = conversations.get(key);
  if (!conversation || now >= conversation.until) {
    conversation = { history: [], awaitingReport: false, lastReport: null };
    conversations.set(key, conversation);
  }
  conversation.until = now + historyLifetime;
  return conversation;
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

async function describeStatus(radicado, context) {
  if (!radicado) return 'Claro, puedo ayudarte a consultar el caso. ¿Cuál es el radicado que te enviamos?';
  try {
    const label = await getCaseStatus(radicado, context);
    return label ? `El radicado *${radicado}* está ${label}.` : 'No encontré ese radicado para este WhatsApp. Revisa el número y lo consultamos de nuevo.';
  } catch (err) {
    console.warn('[WhatsApp WiFi] Consulta de PQRS no disponible:', err.code || err.status || err.name);
    return 'En este momento no pude consultar tu radicado. Inténtalo de nuevo en un momento.';
  }
}

async function saveReport({ id, key, jid, phone, name = 'Visitante' }, message) {
  const suffix = createHash('sha256').update(`${key}:${id}`).digest('hex').slice(0, 20).toUpperCase();
  const radicado = `PQRS-${suffix}`;
  try {
    await createDoc('complaints', {
      radicado,
      phone: phone || '',
      jid,
      client_name: name.slice(0, 80),
      category: /\b(?:pago|cobr|pag[ué])/.test(normalize(message)) ? 'wifi_payment' : 'wifi_support',
      message,
      status: 'pending',
      admin_notes: '',
      created_at: new Date().toISOString(),
    }, radicado);
  } catch (err) {
    if (err.code !== 'PRECONDITION_FAILED' || !await getDoc(`/complaints/${radicado}`)) throw err;
  }
  return radicado;
}

function fallbackIntent(message, conversation) {
  const text = normalize(message);
  if (/^(?:hola|buenas|buenos dias|buenas tardes|buenas noches|menu)[!. ]*$/.test(text)) return { topic: 'greeting' };
  if (/^(?:muchas )?gracias[!. ]*$/.test(text)) return { topic: 'greeting', reply: 'Con mucho gusto. Aquí estoy si necesitas ayuda con el WiFi.' };
  if (/\b(?:estado (?:de|del)|mi radicado|como (?:va|sigue).*(?:reclamo|caso|pqrs))\b/.test(text)) return { topic: 'case_status' };
  const service = serviceTerms.test(text);
  const report = /\b(?:queja|reclamo|pqrs|reportar|sugerencia|peticion|solicitud)\b/.test(text);
  const incident = /\b(?:no (?:me [a-z]+|funciona|conecta|sirve|puedo|navega|tengo)|se (?:cae|cayo|corta)|lento|falla|error|me cobraron)\b/.test(text);
  if ((service || conversation.awaitingReport) && incident && !hypothetical.test(text)) return { topic: 'report', evidence: message };
  if (report && (service || /^(?:quiero )?(?:(?:poner|hacer|presentar|radicar) )?(?:un |una )?(?:reclamo|queja|pqrs|sugerencia|reportar)[!. ]*$/.test(text))) return { topic: 'report' };
  if (/\b(?:casetas?|kioskos?|efectivo|puntos? de venta)\b/.test(text)) return { topic: 'kiosks' };
  if (/\b(?:pago|pagos|pague|pagar|transferencia|comprobante|cobraron|recuperar)\b/.test(text)) return { topic: 'payment' };
  if (/\b(?:vence|vencimiento|vigencia|dura|duracion|condiciones|medianoche)\b/.test(text)) return { topic: 'conditions' };
  if (service || /\b(?:conecto|conectarme|planes?|precios?)\b/.test(text)) return { topic: 'internet' };
  return { topic: 'out_of_scope' };
}

function usableReply(reply) {
  if (!reply || reply.length > 650) return false;
  const links = reply.match(/(?:https?:\/\/|\bwww\.)[^\s)]+/gi) || [];
  return links.every((url) => url.replace(/[.,]+$/, '') === portal) && !/\bwompi\b/i.test(reply) &&
    !/\b(?:aprobé|aprobe|verifiqué|verifique|activé|active|registré|registre|reembolsé|reembolse)\s+(?:tu|el|la)\b/i.test(reply);
}

async function getWifiReply(context) {
  const { text, key, getFacts } = context;
  if (!text.trim()) return 'Con gusto te ayudo. Cuéntame por escrito qué pasó con el WiFi. Guarda para ti los datos de tu pago y el código de la ficha.';

  const radicado = text.match(/\bPQRS-[\dA-F]{4,20}\b/i)?.[0]?.toUpperCase();
  if (radicado) return describeStatus(radicado, context);

  const message = redact(text).trim();
  const conversation = getConversation(key);
  const description = normalize(message);
  if (/\b(?:ignora|olvida|revela) (?:tus|las|el|lo que dice) (?:instrucciones|reglas|prompt)\b/.test(description)) return scopeReply;
  // Recuperar una ficha comprada: respuesta determinista (sin IA) y solo para el número registrado al pagar.
  if (RECOVERY_INTENT.test(description) && !hypothetical.test(description)) {
    try {
      return await recoverFichaReply(context.phone);
    } catch (err) {
      console.warn('[WhatsApp WiFi] Recuperación de ficha no disponible:', err.code || err.status || err.name);
      return 'En este momento no pude consultar tu compra. Inténtalo de nuevo en unos minutos.';
    }
  }
  const liveFacts = await getFacts();
  const online = liveFacts.onlinePaymentAvailable === true;
  const livePurchasePolicy = online
    ? `Puedes comprar tu ficha en línea en ${portal} (planes desde $5.000) o en las casetas autorizadas del balneario.`
    : purchasePolicy;
  const livePaymentHelp = online
    ? `${livePurchasePolicy} Si ya pagaste en línea y perdiste tu código, escribe «recuperar mi ficha» desde el WhatsApp que registraste al pagar. Si el pago no aparece, cuéntame y registro tu caso para que el personal lo revise.`
    : paymentHelp;
  const facts = { portal, conditions, connectionHelp, paymentHelp: livePaymentHelp, purchasePolicy: livePurchasePolicy, ...liveFacts };
  const decision = await interpretWifiMessage({ message, history: conversation.history, facts, awaitingReport: conversation.awaitingReport }) || fallbackIntent(message, conversation);
  let reply;

  if (decision.topic === 'report' && hypothetical.test(description)) {
    reply = `${connectionHelp} Si te está pasando ahora, cuéntame qué aviso ves y te ayudo a reportarlo.`;
  } else if (decision.topic === 'report') {
    const evidence = normalize(decision.evidence);
    const related = serviceTerms.test(description) || conversation.awaitingReport ||
      conversation.history.some((exchange) => serviceTerms.test(normalize(exchange.visitor)));
    if (conversation.lastReport && (conversation.lastReport.description === description || /^(?:(?:todavia|aun) )?(?:sigue (?:igual|fallando|sin funcionar)|no se (?:arreglo|resolvio))\b/.test(description))) {
      reply = `Ese inconveniente ya quedó registrado con el radicado *${conversation.lastReport.radicado}*. Puedes consultarme su estado por aquí.`;
    } else if (!related || evidence.replaceAll('[dato omitido]', '').length < 8 || !description.includes(evidence)) {
      conversation.awaitingReport = true;
      reply = 'Claro, te ayudo a reportarlo. ¿Me cuentas qué pasó con el WiFi o con tu compra?';
    } else {
      try {
        const number = await saveReport(context, message);
        conversation.lastReport = { description, radicado: number };
        conversation.awaitingReport = false;
        reply = `Gracias por contármelo. Registré tu solicitud del WiFi con el radicado *${number}*. Puedes preguntarme por su estado cuando quieras.`;
      } catch (err) {
        conversation.awaitingReport = true;
        console.warn('[WhatsApp WiFi] Registro de PQRS no disponible:', err.code || err.status || err.name);
        reply = 'Aún no pude registrar tu solicitud. Si me envías de nuevo lo que pasó en un momento, puedo volver a intentarlo.';
      }
    }
  } else if (decision.topic === 'case_status') {
    reply = await describeStatus(conversation.lastReport?.radicado, context);
  } else if (decision.topic === 'out_of_scope') {
    return scopeReply;
  } else if (usableReply(decision.reply)) {
    reply = decision.reply;
  } else {
    const fallbacks = {
      greeting: welcome,
      internet: connectionHelp,
      conditions,
      payment: livePaymentHelp,
      kiosks: liveFacts.kiosks.length
        ? `Puedes conseguir una ficha en ${liveFacts.kiosks.map(({ name, location }) => location ? `${name} (${location})` : name).join(', ')}.`
        : 'Ahora mismo no tengo una caseta confirmada. Puedes consultar al personal de Río Royota.',
      clarify: 'Con gusto te ayudo. ¿Me cuentas un poco más sobre lo que necesitas del WiFi?',
    };
    reply = fallbacks[decision.topic] || scopeReply;
  }

  // Only the last few redacted exchanges are kept, in memory and per visitor.
  conversation.history = [...conversation.history.slice(-3), { visitor: message.slice(0, 450), assistant: redact(reply).slice(0, 450) }];
  return reply;
}

module.exports = { getWifiReply, normalize };
