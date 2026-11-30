'use strict';

const { createDoc, getDoc } = require('./firestore-store');
const { firestoreFetch, getBaseUrl, toFirestoreFields } = require('./firestore-client');

const statuses = new Set(['pending', 'in_progress', 'resolved']);

async function enqueueCaseReply({ phone, message, complaintId, status, note }) {
  if (!/^[\w-]{1,150}$/.test(complaintId) || !statuses.has(status)) {
    const error = new Error('Selecciona un estado válido para la PQRS.');
    error.status = 400;
    throw error;
  }
  await createDoc('whatsapp_outbox', {
    target: String(phone),
    message: String(message),
    complaint_id: complaintId,
    status,
    note: String(note || message),
    created_at: new Date().toISOString(),
    sent: false,
  });
}

function update(name, data, version) {
  return {
    update: { name, fields: toFirestoreFields(data) },
    updateMask: { fieldPaths: Object.keys(data) },
    currentDocument: version ? { updateTime: version } : { exists: true },
  };
}

async function finishCaseReply(outbox) {
  const fields = outbox.fields || {};
  const sentAt = new Date().toISOString();
  const writes = [update(outbox.name, { sent: true, sent_at: sentAt }, outbox.updateTime)];
  const id = fields.complaint_id?.stringValue;
  const status = fields.status?.stringValue;
  if (id && /^[\w-]{1,150}$/.test(id) && statuses.has(status)) {
    const path = `/complaints/${id}`;
    const complaint = await getDoc(path);
    if (complaint) {
      const requestedAt = fields.created_at?.stringValue || sentAt;
      const note = fields.note?.stringValue || fields.message?.stringValue || '';
      const at = new Date(sentAt).toLocaleString('es-CO', { timeZone: 'America/Bogota' });
      const data = {
        admin_notes: [complaint.admin_notes, `[WhatsApp ${at}] ${note}`].filter(Boolean).join('\n'),
        updated_at: sentAt,
        last_reply_sent_at: sentAt,
      };
      const requestTime = Date.parse(requestedAt);
      const previousRequestTime = Date.parse(complaint.last_reply_requested_at) || 0;
      const manualUpdateTime = complaint.updated_at === complaint.last_reply_sent_at ? 0 : (Date.parse(complaint.updated_at) || 0);
      if (requestTime >= previousRequestTime && requestTime >= manualUpdateTime) {
        data.status = status;
        data.last_reply_requested_at = requestedAt;
      }
      const name = outbox.name.split('/whatsapp_outbox/')[0] + path;
      writes.push(update(name, data, complaint._updateTime));
    }
  }

  const response = await firestoreFetch(`${getBaseUrl()}:commit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ writes }),
  });
  if (!response.ok) throw new Error(`No se pudo confirmar el envío en Firestore (${response.status}).`);
}

module.exports = { enqueueCaseReply, finishCaseReply };
