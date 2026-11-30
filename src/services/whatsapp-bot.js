/** Servicio de WhatsApp para soporte del WiFi de Río Royota. */
'use strict';

const path = require('path');
const fs   = require('fs');
const pino = require('pino');
const QRCode = require('qrcode');
const qrcodeTerminal = require('qrcode-terminal');

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  normalizeMessageContent,
  Browsers,
} = require('@whiskeysockets/baileys');

const config = require('../config');
const { getDb } = require('../database');
const { firestoreFetch, toFirestoreFields, isFirestoreQuotaBackoffActive } = require('./firestore-client');
const { getWifiReply, normalize } = require('./whatsapp-support');
const { acceptMessage, isPaused, restoreSupportBlocks, senderKey } = require('./whatsapp-abuse');
const { getKiosksLive } = require('./firestore-store');
const {
  restoreBaileysAuthFromFirestore,
  saveFileToFirestore,
  syncAllAuthFilesToFirestore,
  clearAllBaileysAuth,
} = require('./firestore-baileys-auth');

const AUTH_DIR = path.join(__dirname, '..', '..', 'data', 'baileys_auth');
const logger = pino({ level: 'silent' });

let _sock = null;
let _reconnectTimer = null;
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
          updatedAt: new Date().toISOString(),
        }),
      }),
    });
  } catch (_) {}
}

const _outboxDispatching = new Set();

function formatKiosksList(kiosks, full = false) {
  if (!kiosks || !kiosks.length) {
    return 'Consulta al personal de Río Royota por los puntos de venta disponibles.';
  }
  return kiosks.map((k) => {
    let line = `📍 *${k.name}:* ${k.location}`;
    if (full && k.notes) line += ` _(${k.notes})_`;
    return line;
  }).join('\n');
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

async function startWhatsAppBot(forceClean = false) {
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

  if (forceClean) {
    console.log('[WhatsApp Bot] Limpiando credenciales locales y en Firestore para nuevo QR...');
    await clearAllBaileysAuth(AUTH_DIR);
  } else {
    if (!fs.existsSync(path.join(AUTH_DIR, 'creds.json'))) {
      console.log('[WhatsApp Bot] Verificando respaldo de sesión en Firestore...');
      await restoreBaileysAuthFromFirestore(AUTH_DIR);
    }
  }

  if (!fs.existsSync(AUTH_DIR)) {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
  }

  _state.status = 'connecting';
  _state.lastError = null;
  console.log('[WhatsApp Bot] Iniciando servicio de WhatsApp con Baileys...');

  try {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: [2, 3000, 1043857760] }));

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
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const isRestartRequired = statusCode === 515;
        const isRegistered = Boolean(state.creds?.registered);

        console.log(`[WhatsApp Bot] Conexión cerrada (Código: ${statusCode}). Registrado: ${isRegistered}`);

        if (isLoggedOut) {
          _state.status = 'disconnected';
          _state.qr = null;
          _state.qrCodeDataUrl = null;
          _state.user = null;
          syncWhatsAppStateToFirestore();
          await clearAllBaileysAuth(AUTH_DIR);
          _reconnectTimer = setTimeout(() => startWhatsAppBot(true), 2500);
        } else {
          const delay = isRestartRequired ? 1000 : 2500;
          _state.status = 'connecting';
          if (!isRegistered) syncWhatsAppStateToFirestore();
          _reconnectTimer = setTimeout(() => startWhatsAppBot(false), delay);
        }
      } else if (connection === 'open') {
        _state.status = 'connected';
        _state.qr = null;
        _state.qrCodeDataUrl = null;
        _state.user = sock.user;
        syncWhatsAppStateToFirestore();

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
        const { id, remoteJid, remoteJidAlt, fromMe } = msg.key;
        if (fromMe || !id || !remoteJid || !/@(?:s\.whatsapp\.net|lid)$/.test(remoteJid)) continue;
        const content = normalizeMessageContent(msg.message);
        if (!content || content.protocolMessage || content.reactionMessage || content.senderKeyDistributionMessage) continue;

        try {
          const phone = await resolveSenderPhone(sock, remoteJid, remoteJidAlt);
          const text = content.conversation || content.extendedTextMessage?.text || '';
          const key = senderKey(remoteJid, phone);
          const signature = normalize(text).replace(/\s+/g, ' ').slice(0, 500);
          if (!await acceptMessage(key, id, signature, Date.now())) continue;
          const reply = await getWifiReply({
            jid: remoteJid,
            phone,
            text,
            getKiosks: async () => formatKiosksList(await getKiosksLive({ db: getDb() }), true),
          });
          if (!isPaused(key)) await sock.sendMessage(remoteJid, { text: reply }, { quoted: msg });
        } catch (err) {
          console.error('[WhatsApp WiFi] No se pudo atender un mensaje:', err.code || err.name);
        }
      }
    });
  } catch (err) {
    console.error('[WhatsApp Bot] Error al inicializar:', err);
    _state.status = 'disconnected';
    _state.lastError = err.message;
    setTimeout(() => startWhatsAppBot(), 10_000);
  }
}

function getBotStatus() {
  const db = getDb();
  let botNumber = '';
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'whatsapp_number'").get();
    botNumber = row ? row.value : '';
  } catch (_) {}

  if (_state.status === 'disconnected' && !_sock && !_reconnectTimer) {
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
  return await startWhatsAppBot(false);
}

let _outboxPollingInterval = null;

async function checkWhatsAppOutbox() {
  if (!_sock || _state.status !== 'connected' || isFirestoreQuotaBackoffActive()) return;

  try {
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

      _outboxDispatching.add(docId);
      try {
        const jid = getOutboundJid(target);
        const recipient = await resolveSenderPhone(_sock, jid);
        if (isPaused(senderKey(jid, recipient))) continue;

        await sendDirectWhatsAppMessage(target, message);

        await firestoreFetch(`/whatsapp_outbox/${encodeURIComponent(docId)}?updateMask.fieldPaths=sent&updateMask.fieldPaths=sent_at&currentDocument.exists=true`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fields: toFirestoreFields({
              sent: true,
              sent_at: new Date().toISOString(),
            }),
          }),
        });

      } catch (sendErr) {
        console.error(`[WhatsApp Outbox] ❌ Error enviando a ${target}:`, sendErr.message);
      } finally {
        _outboxDispatching.delete(docId);
      }
    }
  } catch (_) {}
}

function startOutboxPolling() {
  if (_outboxPollingInterval) clearInterval(_outboxPollingInterval);
  checkWhatsAppOutbox();
  _outboxPollingInterval = setInterval(checkWhatsAppOutbox, 30_000);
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

async function sendDirectWhatsAppMessage(phoneOrJid, messageText) {
  if (!_sock || _state.status !== 'connected') {
    throw new Error('El bot de WhatsApp no está conectado actualmente. Verifica que el bot esté en verde en el panel.');
  }
  const jid = getOutboundJid(phoneOrJid);

  const text = String(messageText || '').trim();
  if (!text) {
    throw new Error('El mensaje no puede estar vacío');
  }

  await _sock.sendMessage(jid, { text });
  console.log(`[WhatsApp Bot] 💬 Mensaje directo enviado desde el panel a ${jid}`);
  return { success: true, message: `Mensaje enviado exitosamente a ${jid}` };
}

async function shutdownWhatsAppBot() {
  if (_reconnectTimer) {
    clearTimeout(_reconnectTimer);
    _reconnectTimer = null;
  }
  await syncAllAuthFilesToFirestore(AUTH_DIR).catch(() => {});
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
  startWhatsAppBot,
  shutdownWhatsAppBot,
  getBotStatus,
  getLinkedBotPhone,
  logoutBot,
  restartBot,
  sendDirectWhatsAppMessage,
  resolveSenderPhone,
};
