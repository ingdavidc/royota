'use strict';
/**
 * Historial de las conversaciones del bot, para consultarlo en el panel (solo lectura).
 *
 * - El PIN nunca se guarda; los códigos de las fichas y el del restaurante quedan tapados antes de salir de la memoria.
 * - Un documento por chat y por día en `whatsapp_chats`. Los mensajes se juntan un minuto y se agregan en una sola escritura, sin leer antes.
 * - A los 30 días se borra solo. De fotos y audios solo queda que se enviaron.
 * - Nada de esto detiene al bot: si la base falla, el mensaje se reintenta o se descarta y el cliente recibe su respuesta igual.
 * ENABLE_CHAT_HISTORY=false deja de guardar y de mostrar el aviso al cliente.
 */
const KEEP_DAYS = 30;
const FLUSH_MS = 60_000;
const FLUSH_COUNT = 40;
const MAX_PENDING = 500;
const MAX_TEXT = 1500;
const MAX_LIST = 300;
const MAX_PER_DAY = 600; // por chat: un documento de Firestore admite 1 MB
const NOTICE = '\n\n_Esta conversación queda registrada por 30 días para poder atenderte._';
const PIN_HIDDEN = '🔒 PIN oculto';
const DAY_RE = /^20\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const enabled = () => String(process.env.ENABLE_CHAT_HISTORY || 'true').toLowerCase() !== 'false';

const UNIT_RE = /^\d{1,5}(?:h|hs|hr|hrs|horas?|dias?|d|m|min|minutos?|mb|mbps|megas?|gb|g|am|pm|pesos|mil|cop|k)$/i;
const tail = (code) => '••••' + code.slice(-2);

/** Tapa todo lo que sirva para navegar o para entrar al modo vendedor. `isCode` reconoce las fichas que el servidor ya conoce. */
function mask(text, { from = 'c', seller = false, pin = false, isCode = () => false } = {}) {
  let s = String(text || '').slice(0, MAX_TEXT);
  const incoming = from === 'c';
  if (incoming && pin) return PIN_HIDDEN;
  if (incoming) {
    if (/^\d{4,12}$/.test(s.replace(/[\s.,*_-]/g, ''))) return '🔒 Número oculto';
    s = s.replace(/\b((?:pin|clave|contrase[ñn]a|c[oó]digo)\b[^\d\n]{0,20})\d(?:[\s.-]?\d){2,}/gi, '$1••••');
    if (seller) s = s.replace(/\d(?:[\s.-]?\d){3,}/g, '••••');
  } else {
    s = s.replace(/(c[oó]digo[^*\n]{0,60}\*)\d{4}(?=\*)/gi, '$1••••');
  }
  const single = incoming && /^\s*[A-Za-z0-9]{6,10}\s*$/.test(s);
  return s.replace(/[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/g, (word) => {
    const code = word.replace(/-/g, '').toUpperCase();
    if (code.length < 4 || code.length > 40 || /^PQRS-/i.test(word)) return word;
    if (isCode(code) || isCode(word.toUpperCase())) return tail(code);
    if (/[A-Z]/.test(code) && /\d/.test(code)) return code.length < 5 || UNIT_RE.test(code) ? word : tail(code);
    if (/^[A-HJKMNP-Z]{6,10}$/.test(word)) return tail(code); // las letras con que se generan las fichas (sin I, L ni O)
    if (single && /^[A-HJKMNP-Z]+$/.test(code) && (/[^AEU]{4}/.test(code) || !/[AEU]/.test(code))) return tail(code);
    return word;
  });
}

/** Texto de un mensaje de WhatsApp; de los archivos solo dice qué se envió. */
function describe(content = {}) {
  const text = content.conversation || content.extendedTextMessage?.text;
  if (text) return text;
  const kinds = [['imageMessage', '📷 Envió una foto'], ['videoMessage', '🎬 Envió un video'], ['audioMessage', '🎤 Envió un audio'], ['documentMessage', '📄 Envió un documento'],
    ['stickerMessage', '🏷️ Envió un sticker'], ['locationMessage', '📍 Envió una ubicación'], ['contactMessage', '👤 Envió un contacto']];
  const found = kinds.find(([k]) => content[k]);
  const caption = found && content[found[0]].caption;
  return (found ? found[1] : '📎 Envió otro tipo de mensaje') + (caption ? `: ${caption}` : '');
}

function defaultDeps() {
  const store = require('./firestore-store'), client = require('./firestore-client');
  const { getBogotaDateStr } = require('../utils/helpers');
  let find = null;
  return {
    getDoc: store.getDoc, setDoc: store.setDoc, runQuery: store.runQuery,
    day: (now) => getBogotaDateStr(new Date(now)),
    paused: () => !client.hasServiceAccount() || client.isFirestoreBackgroundPaused(),
    isCode: (code) => {
      try { find ||= require('../database').getDb().prepare('SELECT 1 FROM vouchers WHERE code = ?'); return Boolean(find.get(code)); } catch (_) { find = null; return false; }
    },
    // El lector compartido no entiende listas: aquí se sacan los mensajes de la respuesta original.
    conversation: async (query) => {
      const res = await client.firestoreFetch(':runQuery', { method: 'POST', body: JSON.stringify({ structuredQuery: query }) });
      if (!res.ok) throw Object.assign(new Error(`Firestore ${res.status}`), { code: res.status });
      return (await res.json()).filter((r) => r?.document).map(({ document: { fields = {} } }) => ({
        ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, client.decodeFirestoreValue(v)])), items: (fields.items?.arrayValue?.values || []).map((v) => v.stringValue),
      }));
    },
    append: (path, fields, items) => client.commitWrites([{
      update: { name: client.getDocumentResourceName(path), fields: client.toFirestoreFields(fields) },
      updateMask: { fieldPaths: Object.keys(fields) },
      updateTransforms: [{ fieldPath: 'items', appendMissingElements: { values: items.map((x) => ({ stringValue: x })) } }],
    }]),
    remove: async (paths) => { const r = await client.commitWrites(paths.map((p) => ({ delete: client.getDocumentResourceName(p) }))); if (!r.ok) throw new Error(`Firestore ${r.status}`); },
  };
}

function createHistory({ deps, setTimer = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; } } = {}) {
  let _deps = deps, timer = null, flushing = null, seq = 0, cleanedDay = '';
  const d = () => (_deps ||= defaultDeps());
  const pending = new Map(); // ruta -> { fields, items }
  const counts = new Map(); // ruta -> mensajes de hoy
  const noticed = new Set();
  const size = () => { let n = 0; for (const p of pending.values()) n += p.items.length; return n; };

  /** Guarda un mensaje en memoria. Nunca lanza ni espera a la base. */
  function record({ key, who = '', name = '', from, text, seller = false, pin = false, now = Date.now() }) {
    try {
      if (!enabled() || !/^[\da-f]{64}$/.test(key || '') || !text) return;
      const day = d().day(now), path = `whatsapp_chats/${day}_${key}`;
      if (!pending.has(path) && [...counts.keys()].some((p) => !p.startsWith(`whatsapp_chats/${day}`))) counts.clear();
      const n = (counts.get(path) || 0) + 1;
      if (n > MAX_PER_DAY || size() >= MAX_PENDING) return;
      counts.set(path, n);
      const clean = mask(text, { from, seller, pin, isCode: d().isCode }), entry = pending.get(path) || { fields: {}, items: [] };
      Object.assign(entry.fields, { key, day, last_at: new Date(now).toISOString(), last_from: from, last_text: clean.replace(/\s+/g, ' ').slice(0, 120) });
      if (who) entry.fields.who = String(who);
      if (name) entry.fields.name = String(name).slice(0, 60);
      if (seller) entry.fields.kind = 'vendedor'; // nunca se escribe «cliente»: así no se pierde lo ya sabido
      entry.items.push(JSON.stringify({ t: now, n: seq++, f: from, x: clean }));
      pending.set(path, entry);
      if (size() >= FLUSH_COUNT) flush(); else schedule();
    } catch (err) { console.warn('[Historial] Mensaje sin guardar:', err.message); }
  }

  function schedule() { timer ||= setTimer(() => { timer = null; flush(); }, FLUSH_MS); }

  async function run() {
    if (!pending.size) return;
    if (d().paused()) return schedule();
    const batch = [...pending]; pending.clear();
    await Promise.all(batch.map(async ([path, e]) => {
      let status = 0;
      try { const r = await d().append(path, e.fields, e.items); if (r.ok) return; status = r.status; } catch (_) { /* sin respuesta: se reintenta; repetir no duplica */ }
      if (status === 400 || status === 403 || status === 413) return console.warn('[Historial] La base rechazó', e.items.length, 'mensaje(s):', status);
      const later = pending.get(path);
      pending.set(path, later ? { fields: { ...e.fields, ...later.fields }, items: [...e.items, ...later.items] } : e);
      schedule();
    }));
  }
  /** Una escritura a la vez; nunca lanza. */
  function flush() {
    return flushing ||= run().catch((err) => console.warn('[Historial] Sin guardar:', err.message)).finally(() => { flushing = null; });
  }

  /** Aviso de tratamiento de datos: una sola vez por cliente. Solo se guarda la huella del chat y la fecha. */
  async function noticeFor(key) {
    if (!enabled() || noticed.has(key)) return '';
    let timeout;
    try {
      const wait = new Promise((r) => { timeout = setTimeout(() => r('tarde'), 2500); });
      const doc = d().paused() ? null : await Promise.race([d().getDoc(`/whatsapp_chat_notices/${key}`), wait]);
      if (doc && doc !== 'tarde') { noticed.add(key); return ''; }
    } catch (_) { /* ante la duda, se avisa */ } finally { clearTimeout(timeout); }
    return NOTICE;
  }
  function markNoticed(key, now = Date.now()) {
    if (noticed.size > 5000) noticed.clear();
    noticed.add(key);
    Promise.resolve().then(() => d().setDoc(`/whatsapp_chat_notices/${key}`, { at: new Date(now).toISOString() })).catch(() => {});
  }

  const view = (x) => ({ key: x.key, who: x.who || '', name: x.name || '', kind: x.kind === 'vendedor' ? 'vendedor' : 'cliente', last_at: x.last_at || '', last_from: x.last_from || '', last_text: x.last_text || '' });
  const where = (field, op, value) => ({ fieldFilter: { field: { fieldPath: field }, op, value: { stringValue: value } } });

  /** Un renglón por chat entre dos días. Cuesta una lectura por chat y por día. */
  async function list({ from, to }) {
    if (!DAY_RE.test(from) || !DAY_RE.test(to) || from > to) throw Object.assign(new Error('Fechas no válidas'), { status: 400 });
    await flush();
    const rows = await d().runQuery({
      from: [{ collectionId: 'whatsapp_chats' }],
      select: { fields: ['key', 'who', 'name', 'kind', 'day', 'last_at', 'last_from', 'last_text'].map((fieldPath) => ({ fieldPath })) },
      where: { compositeFilter: { op: 'AND', filters: [where('day', 'GREATER_THAN_OR_EQUAL', from), where('day', 'LESS_THAN_OR_EQUAL', to)] } },
      orderBy: [{ field: { fieldPath: 'day' }, direction: 'DESCENDING' }], limit: MAX_LIST,
    });
    const chats = new Map();
    for (const x of rows.sort((a, b) => String(b.last_at).localeCompare(String(a.last_at)))) {
      const old = chats.get(x.key);
      if (!old) chats.set(x.key, view(x));
      else { if (x.kind === 'vendedor') old.kind = 'vendedor'; old.name ||= x.name || ''; old.who ||= x.who || ''; }
    }
    return { chats: [...chats.values()], truncated: rows.length >= MAX_LIST };
  }

  /** Conversación completa de un chat (hasta 30 días). */
  async function open(key) {
    if (!/^[\da-f]{64}$/.test(key || '')) throw Object.assign(new Error('Chat no válido'), { status: 400 });
    await flush();
    const rows = (await d().conversation({ from: [{ collectionId: 'whatsapp_chats' }], where: where('key', 'EQUAL', key), limit: KEEP_DAYS + 5 })).sort((a, b) => a.day.localeCompare(b.day));
    if (!rows.length) return null;
    const messages = [];
    for (const r of rows) for (const raw of r.items) { try { const m = JSON.parse(raw); messages.push({ at: m.t, n: m.n, from: m.f, text: m.x }); } catch (_) { /* renglón dañado */ } }
    messages.sort((a, b) => a.at - b.at || a.n - b.n);
    const last = view(rows[rows.length - 1]);
    if (rows.some((r) => r.kind === 'vendedor')) last.kind = 'vendedor';
    return { ...last, messages: messages.map(({ at, from, text }) => ({ at, from, text })) };
  }

  /** Borra lo de más de 30 días. Una consulta al día y una por arranque. */
  async function cleanup(now = Date.now()) {
    const today = d().day(now);
    if (cleanedDay === today) return 0;
    const cutoff = d().day(now - KEEP_DAYS * 86_400_000);
    let total = 0;
    for (let i = 0; i < 5; i++) {
      const rows = await d().runQuery({ from: [{ collectionId: 'whatsapp_chats' }], select: { fields: [{ fieldPath: 'day' }] }, where: where('day', 'LESS_THAN', cutoff), limit: 200 });
      if (rows.length) await d().remove(rows.map((r) => `whatsapp_chats/${r._id}`));
      total += rows.length;
      if (rows.length < 200) { cleanedDay = today; break; }
    }
    return total;
  }

  return { record, flush, noticeFor, markNoticed, list, open, cleanup };
}

module.exports = { ...createHistory(), createHistory, mask, describe, enabled, NOTICE, PIN_HIDDEN };
