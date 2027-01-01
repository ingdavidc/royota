/** Servicio de WhatsApp para soporte del WiFi de Río Royota. */
'use strict';

const path = require('path');
const fs   = require('fs');
const { createHash } = require('node:crypto');
const pino = require('pino');
const QRCode = require('qrcode');
const qrcodeTerminal = require('qrcode-terminal');

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  normalizeMessageContent,
  Browsers,
} = require('@whiskeysockets/baileys');

const config = require('../config');
const { getDb } = require('../database');
const { firestoreFetch, toFirestoreFields, isFirestoreQuotaBackoffActive } = require('./firestore-client');
const { getWifiReply, normalize } = require('./whatsapp-support');
const { handleSellerMessage, inspectSeller } = require('./whatsapp-seller');
const history = require('./chat-history');
const { acceptMessage, isPaused, restoreSupportBlocks, senderKey } = require('./whatsapp-abuse');
const { getKiosksLive, getPlansLive, getSettingsLive, setDoc } = require('./firestore-store');
const { isPlanAvailableOnline } = require('./online-payment-plans');
const { finishCaseReply } = require('./whatsapp-case-replies');
const { interpretWifiMessage } = require('./gemini-support');
const {
  restoreBaileysAuthFromFirestore,
  saveFileToFirestore,
  syncAllAuthFilesToFirestore,
  clearAllBaileysAuth,
} = require('./firestore-baileys-auth');
const { STABLE_CONNECTION_MS, resolveWaVersion, createRetryPolicy } = require('./whatsapp-connection');

const AUTH_DIR = path.join(__dirname, '..', '..', 'data', 'baileys_auth');
const logger = pino({ level: 'silent' });

let _sock = null;
let _reconnectTimer = null;
let _starting = null;
let _halted = false;
let _stableTimer = null;
const _retry = createRetryPolicy();
let _conversationProbe = null;
let _conversationAiStatus = config.whatsapp.geminiApiKey ? 'checking' : 'missing_key';
let _state = {
  status: 'disconnected',
  qr: null,
  qrCodeDataUrl: null,
  user: null,
  lastError: null,
};

async function syncWhatsAppStateToFirestore() {
  try {
    let rawPhone = '573174251419';
    if (_state.user && _state.user.id) {
      rawPhone = _state.user.id.split(':')[0].replace(/\D/g, '');
    }
    await firestoreFetch('/telemetry/whatsapp', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: toFirestoreFields({
          status: _state.status || 'disconnected',
          qrCodeDataUrl: _state.qrCodeDataUrl || '',
          botPhone: rawPhone,
          user: _state.user ? JSON.stringify(_state.user) : '',
          conversationAi: _conversationAiStatus,
          updatedAt: new Date().toISOString(),
        }),
      }),
    });
  } catch (_) {}
}

const _outboxDispatching = new Set();
const _outboxAccepted = new Map();
const _wifiReplyQueues = new Map();

async function readWifiFacts() {
  const db = getDb();
  const [kiosks, plans, settings] = await Promise.all([getKiosksLive({ db }), getPlansLive({ db }), getSettingsLive({ db })]);
  const onlinePaymentEnabled = !['0', 'false'].includes(String(settings.online_purchase_active));
  return {
    kiosks: kiosks.slice(0, 20).map(({ name, location, notes }) => ({ name, location, notes })),
    plans: plans.slice(0, 15).map((plan) => ({
      name: plan.name, duration: plan.duration, price: plan.price,
      availableAtKiosks: true, availableOnline: onlinePaymentEnabled && isPlanAvailableOnline(plan),
    })),
    onlinePaymentAvailable: onlinePaymentEnabled && plans.some(isPlanAvailableOnline),
  };
}

function queueWifiReply(key, task) {
  const next = (_wifiReplyQueues.get(key) || Promise.resolve()).then(task).catch((err) => {
    console.error('[WhatsApp WiFi] No se pudo responder:', err.code || err.name);
  }).finally(() => {
    if (_wifiReplyQueues.get(key) === next) _wifiReplyQueues.delete(key);
  });
  _wifiReplyQueues.set(key, next);
}

/**
 * Resuelve JIDs @lid o @s.whatsapp.net a número telefónico limpio siempre que Baileys disponga del mapeo.
 */
async function resolveSenderPhone(sock, jid, remoteJidAlt = '') {
  const tryExtract = (candidate) => {
    if (typeof candidate !== 'string' || !candidate.endsWith('@s.whatsapp.net')) return '';
    let digits = candidate.split('@')[0].split(':')[0].replace(/\D/g, '');
    if (digits.length === 10 && digits.startsWith('3')) digits = '57' + digits;
    return digits;
  };

  const altDigits = tryExtract(remoteJidAlt);
  if (altDigits) return altDigits;

  const directDigits = tryExtract(jid);
  if (directDigits) return directDigits;

  if (jid && jid.endsWith('@lid') && sock?.signalRepository?.lidMapping?.getPNForLID) {
    try {
      const resolvedPn = await sock.signalRepository.lidMapping.getPNForLID(jid);
      const pnStr = typeof resolvedPn === 'string' ? resolvedPn : (resolvedPn?.pn || '');
      const lidDigits = tryExtract(pnStr);
      if (lidDigits) return lidDigits;
    } catch (_) { /* The LID still identifies the conversation. */ }
  }

  return '';
}

/** Identificador de WhatsApp (LID) sin el dispositivo; '' si el JID es un número. Es lo único que llega de quien usa nombre de usuario. */
const lidUser = (jid) => /^(\d+)(?::\d+)?@lid$/.exec(jid || '')?.[1] || '';

/** Pregunta a WhatsApp el identificador de cada número autorizado (una consulta por conexión; después queda guardado). */
async function lookupLids(phones) {
  const mapping = _sock?.signalRepository?.lidMapping;
  if (!mapping?.getLIDsForPNs || !phones.length) return [];
  const found = await mapping.getLIDsForPNs(phones.map((p) => `${p}@s.whatsapp.net`));
  return (found || []).map(({ pn, lid }) => ({ phone: String(pn).split('@')[0].split(':')[0], lid: lidUser(lid) }));
}

function resetRetries() {
  _halted = false;
  _retry.reset();
}

function haltBot(reason) {
  _halted = true;
  _state.status = 'disconnected';
  _state.lastError = reason;
  console.error(`[WhatsApp Bot] Detenido: ${reason}. La sesión guardada se conserva.`);
  syncWhatsAppStateToFirestore();
}

function scheduleReconnect(minimumDelay) {
  if (_halted) return;
  if (_reconnectTimer) clearTimeout(_reconnectTimer);
  _reconnectTimer = null;
  const delay = _retry.next();
  if (delay === null) return haltBot('se agotaron los intentos de reconexión');
  const wait = minimumDelay ?? delay;
  _state.status = 'connecting';
  console.log(`[WhatsApp Bot] Reintento ${_retry.attempts} en ${Math.round(wait / 1000)} s.`);
  syncWhatsAppStateToFirestore();
  _reconnectTimer = setTimeout(() => { _reconnectTimer = null; startWhatsAppBot(false); }, wait);
}

// Un solo arranque a la vez: la restauración de la sesión termina antes de abrir el socket.
function startWhatsAppBot(forceClean = false) {
  if (!_starting) {
    _starting = openWhatsAppSocket(forceClean).finally(() => { _starting = null; });
  }
  return _starting;
}

async function openWhatsAppSocket(forceClean) {
  if (!config.whatsapp.enabled) {
    console.log('[WhatsApp Bot] Desactivado en configuración (WHATSAPP_ENABLED=false).');
    _state.status = 'disabled';
    return;
  }

  if (_reconnectTimer) {
    clearTimeout(_reconnectTimer);
    _reconnectTimer = null;
  }

  if (_sock) {
    try {
      _sock.ev.removeAllListeners('connection.update');
      _sock.ev.removeAllListeners('creds.update');
      _sock.ev.removeAllListeners('messages.upsert');
      _sock.end(undefined);
    } catch (_) {}
    _sock = null;
  }

  _state.status = 'connecting';
  _state.lastError = null;

  try {
    if (forceClean) {
      console.log('[WhatsApp Bot] Limpiando credenciales locales y en Firestore para nuevo QR...');
      await clearAllBaileysAuth(AUTH_DIR);
    } else if (!fs.existsSync(path.join(AUTH_DIR, 'creds.json'))) {
      console.log('[WhatsApp Bot] Verificando respaldo de sesión en Firestore...');
      // Si la lectura falla, lanza error: nunca se arranca con una sesión vacía encima de una guardada.
      await restoreBaileysAuthFromFirestore(AUTH_DIR);
    }

    fs.mkdirSync(AUTH_DIR, { recursive: true });
    console.log('[WhatsApp Bot] Iniciando servicio de WhatsApp con Baileys...');

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version, source } = await resolveWaVersion(fetchLatestWaWebVersion);
    console.log(`[WhatsApp Bot] Protocolo WhatsApp Web ${version.join('.')} (${source}).`);

    const sock = makeWASocket({
      version,
      logger,
      printQRInTerminal: false,
      auth: state,
      browser: Browsers.ubuntu('Chrome'),
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 60_000,
      defaultQueryTimeoutMs: 60_000,
      keepAliveIntervalMs: 25_000,
    });

    _sock = sock;

    let _keySyncTimer = null;
    function triggerKeysSync() {
      if (_keySyncTimer) clearTimeout(_keySyncTimer);
      _keySyncTimer = setTimeout(() => {
        syncAllAuthFilesToFirestore(AUTH_DIR).catch(() => {});
      }, 3000);
    }

    sock.ev.on('creds.update', async () => {
      try {
        await saveCreds();
        await saveFileToFirestore(AUTH_DIR, 'creds.json');
        triggerKeysSync();
      } catch (err) {
        console.warn('[WhatsApp Bot] Error guardando creds:', err.message);
      }
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        _state.status = 'qr_ready';
        _state.qr = qr;
        try {
          _state.qrCodeDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
        } catch (_) {}

        console.log('\n📱 Nuevo código QR disponible en Panel Admin.\n');
        qrcodeTerminal.generate(qr, { small: true });
        syncWhatsAppStateToFirestore();
      }

      if (connection === 'close') {
        if (_stableTimer) clearTimeout(_stableTimer);
        _stableTimer = null;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const isRestartRequired = statusCode === 515;
        const isLinked = Boolean(state.creds?.me?.id);

        console.log(`[WhatsApp Bot] Conexión cerrada (Código: ${statusCode}). Sesión vinculada: ${isLinked}`);

        _state.qr = null;
        _state.qrCodeDataUrl = null;
        _state.user = null;
        if (isLoggedOut) {
          // Nunca se borra la sesión automáticamente: solo "Cerrar sesión" en el panel.
          haltBot('WhatsApp reportó la sesión como cerrada (401)');
        } else {
          scheduleReconnect(isRestartRequired ? 1000 : undefined);
        }
      } else if (connection === 'open') {
        _stableTimer = setTimeout(() => _retry.reset(), STABLE_CONNECTION_MS);
        _state.status = 'connected';
        _state.qr = null;
        _state.qrCodeDataUrl = null;
        _state.user = sock.user;
        syncWhatsAppStateToFirestore();
        if (!_conversationProbe && config.whatsapp.geminiApiKey) {
          _conversationProbe = interpretWifiMessage({ message: 'Hola, ¿qué pasa si mi ficha de WiFi vence?', history: [], facts: { conditions: 'La ficha vence al terminar el plan.' }, awaitingReport: false })
            .then((result) => {
              _conversationAiStatus = result ? 'ready' : 'unavailable';
              return syncWhatsAppStateToFirestore();
            });
        }

        syncAllAuthFilesToFirestore(AUTH_DIR).catch(() => {});

        let rawPhone = (sock.user?.id || '').split(':')[0].replace(/\D/g, '');
        if (rawPhone.length === 10 && rawPhone.startsWith('3')) {
          rawPhone = '57' + rawPhone;
        }

        console.log(`[WhatsApp Bot] ✅ Conectado exitosamente como: ${sock.user?.name || rawPhone}`);
        startOutboxPolling();

      }
    });

    const supportReady = restoreSupportBlocks();
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      await supportReady;

      for (const msg of messages) {
        const { id, remoteJid, remoteJidAlt, fromMe } = msg.key || {};
        if (fromMe || !id || !remoteJid || !/@(?:s\.whatsapp\.net|lid)$/.test(remoteJid)) continue;
        const content = normalizeMessageContent(msg.message);
        if (!content || content.protocolMessage || content.reactionMessage || content.senderKeyDistributionMessage) continue;

        try {
          const phone = await resolveSenderPhone(sock, remoteJid, remoteJidAlt);
          const text = content.conversation || content.extendedTextMessage?.text || '';
          const key = senderKey(remoteJid, phone);
          const signature = normalize(text).replace(/\s+/g, ' ').slice(0, 500);
          if (!await acceptMessage(key, id, signature, Date.now())) continue;
          queueWifiReply(key, async () => {
            if (isPaused(key) || _sock !== sock) return;
            const lid = lidUser(remoteJid) || lidUser(remoteJidAlt), chat = { key, who: phone, name: msg.pushName };
            // Se mira antes de atender: después de un PIN correcto el bot ya no lo está esperando.
            const { pin } = inspectSeller({ phone, lid });
            const at = Date.now();
            // Modo vendedor primero: sus mensajes (incluido el PIN) nunca llegan a la IA.
            const reply = await handleSellerMessage({ phone, lid, name: msg.pushName, text, lookupLids, notify: sendDirectWhatsAppMessage }).finally(() => {
              history.record({ ...chat, from: 'c', text: history.describe(content), pin, seller: inspectSeller({ phone, lid }).seller, now: at });
            })
              ?? await getWifiReply({ id, key, jid: remoteJid, phone, text, name: msg.pushName, getFacts: readWifiFacts });
            const { seller } = inspectSeller({ phone, lid }), notice = seller ? '' : await history.noticeFor(key);
            if (isPaused(key) || _sock !== sock) return;
            await sock.sendMessage(remoteJid, { text: reply + notice }, { quoted: msg });
            if (notice) history.markNoticed(key);
            history.record({ ...chat, from: 'b', text: reply, seller });
          });
        } catch (err) {
          console.error('[WhatsApp WiFi] No se pudo atender un mensaje:', err.code || err.name);
        }
      }
    });
  } catch (err) {
    console.error('[WhatsApp Bot] Error al inicializar:', err?.message || err?.code || 'error desconocido');
    _state.lastError = err.message;
    scheduleReconnect();
  }
}

function getWhatsAppConnectionState() { return _state.status; }

function getBotStatus() {
  const db = getDb();
  let botNumber = '';
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'whatsapp_number'").get();
    botNumber = row ? row.value : '';
  } catch (_) {}

  if (_state.status === 'disconnected' && !_halted && !_starting && !_sock && !_reconnectTimer) {
    startWhatsAppBot(false).catch(() => {});
  }

  const rawBotPhone = _state.user?.id
    ? _state.user.id.split(':')[0].replace(/\D/g, '')
    : botNumber;

  return {
    ..._state,
    botPhone: rawBotPhone || null,
    paymentPhone: config.whatsapp.paymentPhone,
    hasGeminiKey: !!config.whatsapp.geminiApiKey,
  };
}

function getLinkedBotPhone() {
  const linkedPhone = /^([0-9]{8,15})(?::\d+)?@s\.whatsapp\.net$/.exec(_state.user?.id || '');
  return linkedPhone?.[1] || '';
}

async function logoutBot() {
  resetRetries();
  if (_reconnectTimer) {
    clearTimeout(_reconnectTimer);
    _reconnectTimer = null;
  }
  if (_sock) {
    try {
      _sock.ev.removeAllListeners('connection.update');
      _sock.ev.removeAllListeners('creds.update');
      _sock.ev.removeAllListeners('messages.upsert');
      await _sock.logout();
    } catch (_) {}
    _sock = null;
  }
  _state.status = 'disconnected';
  _state.user = null;
  _state.qr = null;
  _state.qrCodeDataUrl = null;
  await clearAllBaileysAuth(AUTH_DIR);
  await syncWhatsAppStateToFirestore();
  setTimeout(() => startWhatsAppBot(true), 2000);
  return { success: true, message: 'Sesión de WhatsApp cerrada y credenciales eliminadas. Escanea un nuevo QR.' };
}

async function restartBot() {
  resetRetries();
  return await startWhatsAppBot(false);
}

let _outboxPollingInterval = null;
const OUTBOX_POLL_MS = 120_000;
const OUTBOX_MAX_ATTEMPTS = 6;

async function checkWhatsAppOutbox() {
  if (!_sock || _state.status !== 'connected' || isFirestoreQuotaBackoffActive()) return;

  try {
    for (const [id, at] of _outboxAccepted) {
      if (Date.now() - at >= 30 * 60_000) _outboxAccepted.delete(id);
    }
    const res = await firestoreFetch(':runQuery', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'whatsapp_outbox' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'sent' },
              op: 'EQUAL',
              value: { booleanValue: false },
            },
          },
          limit: 15,
        },
      }),
    });
    if (!res.ok) return;

    const rows = await res.json();
    if (!Array.isArray(rows) || !rows.length) return;

    for (const row of rows) {
      const doc = row && row.document;
      if (!doc || !doc.name) continue;
      const f = doc.fields || {};
      const sent = f.sent ? f.sent.booleanValue : false;
      if (sent) continue;

      const docId = doc.name.split('/').pop();
      if (_outboxDispatching.has(docId)) continue;

      const phone = f.phone ? f.phone.stringValue : '';
      const target = f.target ? f.target.stringValue : (f.jid ? f.jid.stringValue : phone);
      const message = f.message ? f.message.stringValue : '';

      if (!target || !message) continue;

      // Reintentos limitados y con espera creciente; los mensajes caducados o agotados se cierran como fallidos.
      const attempts = Number(f.attempts?.integerValue || 0);
      const nextAt = Date.parse(f.next_attempt_at?.stringValue || '') || 0;
      const expiresAt = Date.parse(f.expires_at?.stringValue || '') || 0;
      if (expiresAt && expiresAt < Date.now()) {
        await setDoc(`/whatsapp_outbox/${encodeURIComponent(docId)}`, { sent: true, failed: true, failed_reason: 'expirado' }).catch(() => {});
        continue;
      }
      if (nextAt > Date.now()) continue;

      _outboxDispatching.add(docId);
      try {
        const jid = getOutboundJid(target);
        const recipient = await resolveSenderPhone(_sock, jid);
        if (isPaused(senderKey(jid, recipient))) continue;

        if (!_outboxAccepted.has(docId)) {
          const messageId = `3EB0${createHash('sha256').update(docId).digest('hex').slice(0, 18).toUpperCase()}`;
          await sendDirectWhatsAppMessage(target, message, { messageId });
          _outboxAccepted.set(docId, Date.now());
        }
        await finishCaseReply(doc);
        _outboxAccepted.delete(docId);
      } catch (sendErr) {
        console.error('[WhatsApp Outbox] ❌ Error enviando un mensaje:', sendErr.message);
        const used = attempts + 1;
        const patch = used >= OUTBOX_MAX_ATTEMPTS
          ? { attempts: used, sent: true, failed: true, failed_reason: 'intentos agotados' }
          : { attempts: used, next_attempt_at: new Date(Date.now() + Math.min(60_000 * 2 ** used, 30 * 60_000)).toISOString() };
        await setDoc(`/whatsapp_outbox/${encodeURIComponent(docId)}`, patch).catch(() => {});
      } finally {
        _outboxDispatching.delete(docId);
      }
    }
  } catch (_) {}
}

function startOutboxPolling() {
  if (_outboxPollingInterval) clearInterval(_outboxPollingInterval);
  checkWhatsAppOutbox();
  _outboxPollingInterval = setInterval(checkWhatsAppOutbox, OUTBOX_POLL_MS);
}

/** Envío inmediato tras encolar una ficha (el sondeo periódico queda como respaldo). */
function kickOutbox() {
  if (_sock && _state.status === 'connected') checkWhatsAppOutbox().catch(() => {});
}

function getOutboundJid(phoneOrJid) {
  const raw = String(phoneOrJid || '').trim();
  let jid = '';
  if (raw.endsWith('@lid') || raw.endsWith('@s.whatsapp.net')) {
    jid = raw;
  } else if (raw.length > 12 && !raw.startsWith('57')) {
    jid = raw + '@lid';
  } else {
    let clean = raw.replace(/\D/g, '');
    if (clean.length === 10 && clean.startsWith('3')) {
      clean = '57' + clean;
    }
    if (!clean || clean.length < 8) {
      throw new Error('Número de teléfono o destinatario inválido: ' + phoneOrJid);
    }
    jid = clean + '@s.whatsapp.net';
  }

  return jid;
}

/** Lo que el bot envía por su cuenta o desde el panel también queda en el historial. */
async function recordDirect(jid, text) {
  const phone = await resolveSenderPhone(_sock, jid);
  history.record({ key: senderKey(jid, phone), who: phone, from: 'b', text, seller: inspectSeller({ phone, lid: lidUser(jid) }).seller });
}

async function sendDirectWhatsAppMessage(phoneOrJid, messageText, options) {
  if (!_sock || _state.status !== 'connected') {
    throw new Error('El bot de WhatsApp no está conectado actualmente. Verifica que el bot esté en verde en el panel.');
  }
  const jid = getOutboundJid(phoneOrJid);

  const text = String(messageText || '').trim();
  if (!text) {
    throw new Error('El mensaje no puede estar vacío');
  }

  await _sock.sendMessage(jid, { text }, options);
  recordDirect(jid, text).catch(() => {});
  console.log(`[WhatsApp Bot] 💬 Mensaje directo enviado desde el panel a ${jid}`);
  return { success: true, message: `Mensaje enviado exitosamente a ${jid}` };
}

async function shutdownWhatsAppBot() {
  if (_reconnectTimer) {
    clearTimeout(_reconnectTimer);
    _reconnectTimer = null;
  }
  await Promise.all([history.flush(), syncAllAuthFilesToFirestore(AUTH_DIR).catch(() => {})]);
  if (_sock) {
    try {
      _sock.ev.removeAllListeners('connection.update');
      _sock.ev.removeAllListeners('creds.update');
      _sock.ev.removeAllListeners('messages.upsert');
      _sock.end(undefined);
    } catch (_) {}
    _sock = null;
  }
}

module.exports = {
  getWhatsAppConnectionState,
  startWhatsAppBot,
  shutdownWhatsAppBot,
  getBotStatus,
  getLinkedBotPhone,
  logoutBot,
  restartBot,
  sendDirectWhatsAppMessage,
  kickOutbox,
  resolveSenderPhone,
  lidUser,
};
