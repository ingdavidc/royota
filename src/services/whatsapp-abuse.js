'use strict';

const { createHash } = require('node:crypto');
const { getDb } = require('../database');
const { runQuery, setDoc } = require('./firestore-store');

// Only chat rate-limit state is persisted here.
const MINUTE = 60_000;
const PAUSE = 60 * MINUTE;
const sessions = new Map();
let nextCleanup = 0;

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

  if (isPaused(key, now)) return false;
  let state = sessions.get(key);
  if (!state) {
    state = { lastSeen: now, recent: new Map() };
    sessions.set(key, state);
  }
  for (const [messageId, entry] of state.recent) {
    if (now - entry.time >= MINUTE) state.recent.delete(messageId);
  }
  if (state.recent.has(id)) return false;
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
    return false;
  }
  return true;
}

module.exports = { acceptMessage, isPaused, restoreSupportBlocks, senderKey };
