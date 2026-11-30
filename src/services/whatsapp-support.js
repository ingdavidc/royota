'use strict';

const { getDoc, runQuery } = require('./firestore-store');

const PORTAL = 'https://royota.dctelematica.com/';

const menu = [
  '¡Bienvenido al WiFi del Balneario Río Royota! Soy el asistente de esta red. Escribe una opción:',
  '1. Conectar o solucionar un problema de WiFi',
  '2. Condiciones de las fichas y del servicio',
  '3. Casetas para comprar fichas WiFi',
  '4. Cómo consultar un pago de WiFi',
  '5. Consultar una PQRS del WiFi',
].join('\n');

const conditions = 'Tu ficha vence al terminar el tiempo del plan o a las 12:00 de la noche (hora de Colombia), lo que ocurra primero. Tienes un intento diario de pago en línea por dispositivo. Si el pago quedó confirmado, puedes pedir ayuda para recuperar esa compra sin iniciar otro pago. Las fichas en efectivo se compran en las casetas autorizadas.';
const connectionHelp = 'Conéctate a la red WiFi de Río Royota y abre el portal. En «Activar Ficha de Internet» escribe el código tal como aparece en tu ficha y toca «Conectar al Internet». Si la ficha está vigente, puedes volver a conectarte a la misma red. Si el problema continúa, acércate al personal de Río Royota.';
const paymentHelp = `Abre ${PORTAL} y toca «Consultar mi pago» si aparece. Si el portal no muestra la compra o pagaste en una visita anterior, pide al personal de Río Royota que revise el pago original. Ten a mano la fecha y la referencia para mostrarlas al personal. Evita repetir el pago mientras se revisa.`;
const complaintHelp = 'Si ya tienes un radicado de WiFi, escribe ESTADO seguido del número. Para presentar un reclamo nuevo, acércate al personal de Río Royota.';
const statusLabels = { pending: 'Pendiente de revisión', in_progress: 'En revisión', resolved: 'Resuelto' };

function normalize(text = '') {
  return text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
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

async function getWifiReply({ jid, phone, text, getKiosks }) {
  const command = normalize(text).replace(/^[¿¡]+|[?!.,]+$/g, '');
  if (!command) return 'Para consultar sobre el WiFi, escribe MENU. Evita compartir fotos de pagos, claves o el PIN de tu ficha.';
  if (/^(menu|hola|buenas|buenos dias|buenas tardes|buenas noches|cancelar)$/.test(command)) return menu;

  const status = command.match(/^(?:estado(?:\s+de)?\s+#?)?(pqrs-[a-f\d]{4,20})$/);
  if (status) {
    const radicado = status[1].toUpperCase();
    try {
      const label = await getCaseStatus(radicado, { jid, phone });
      return label ? `*${radicado}* · ${label}.` : 'No encontré ese radicado para este WhatsApp. Verifica el número o consulta al personal de Río Royota.';
    } catch (err) {
      console.error('[WhatsApp WiFi] No se pudo consultar una PQRS:', err.code || err.status || err.name);
      return 'La consulta de reclamos está temporalmente ocupada. Intenta con el mismo radicado en un momento.';
    }
  }

  if (/^(?:5|estado|pqrs)$/.test(command) || /\b(?:quejas?|reclamos?|radicado|pqrs)\b/.test(command)) return complaintHelp;
  if (command === '1' || /\b(?:activar (?:mi )?ficha|como (?:me )?conecto|no conecta|no navega|no tengo internet|soporte wifi|ayuda con mi ficha wifi|wifi (?:lento|no funciona))\b/.test(command)) return connectionHelp;
  if (/^(?:2|condiciones(?: del servicio)?|vigencia|vencimiento)$/.test(command) ||
    (/\b(?:wifi|ficha|plan)\b/.test(command) && /\b(?:condiciones|vigencia|vence|vencimiento|duracion|dura)\b/.test(command))) {
    return conditions;
  }
  if (command === '3' || /\b(?:casetas?|puntos? de venta|pago en efectivo)\b/.test(command)) return `*Casetas autorizadas de fichas WiFi*\n${await getKiosks()}`;
  if (/^(?:4|recuperar)$/.test(command) || /\b(?:ya pague|pague .*ficha|consultar (?:mi |el )?pago|pago (?:anterior|pendiente|confirmado)|me cobraron|comprobante|recuperar (?:mi )?ficha)\b/.test(command)) return paymentHelp;
  if (/^(?:planes?|precios?|comprar ficha|pago en linea)$/.test(command)) return `Consulta los planes y paga en el portal del WiFi ${PORTAL}. Para ver dónde comprar en efectivo, escribe CASETAS.`;
  return 'Este canal responde consultas sobre el WiFi de Río Royota. Escribe MENU para ver las opciones.';
}

module.exports = { getWifiReply, normalize };
