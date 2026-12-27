'use strict';
/** Consumo diario de Firestore: suma tras un reinicio, avisos, y que medir nunca falle ni pise datos. Sin red. node scripts/test-consumo-base.cjs */
const assert = require('node:assert/strict');
const { createUsage } = require('../src/services/firestore-usage');
const T = Date.parse('2026-12-27T15:00:00Z');
const dia = (n) => new Date(n - 8 * 3600e3).toISOString().slice(0, 10);

(async () => {
  let doc = null; const enviados = [];
  const nueva = (own, extra = {}) => createUsage({
    snapshot: (n) => ({ day: own.day || dia(n), total: { reads: 0, writes: 0, deletes: 0, errors429: 0, ...own } }),
    load: async () => doc, save: async (d) => { doc = d; }, send: async (m) => { enviados.push(m); }, connected: () => true, ...extra,
  });
  // 1. Un reinicio no pone la suma del día en cero.
  const a = { reads: 20000, writes: 500 }; const u1 = nueva(a); await u1.tick(T);
  assert.equal(doc.reads, 20000); assert.equal(doc.percent, 40);
  const b = { reads: 100 }; const u2 = nueva(b);
  assert.equal(u2.summary(T).complete, false, 'antes de retomar avisa que está incompleto');
  await u2.tick(T + 1); assert.equal(u2.summary(T + 1).total.reads, 20100); assert.equal(doc.reads, 20100);
  await u2.tick(T + 2); assert.equal(doc.reads, 20100, 'guardar dos veces no duplica');
  assert.equal(enviados.length, 0);
  // 2. Avisa una vez al 60 % y otra al 85 %, también después de un reinicio.
  b.reads = 10500; await u2.tick(T + 3); await u2.tick(T + 4); assert.equal(enviados.length, 1); assert.match(enviados[0], /61 %/);
  const c = { reads: 1000 }; const u3 = nueva(c); await u3.tick(T + 5); assert.equal(enviados.length, 1, 'no repite el aviso tras reiniciar');
  c.reads = 14000; await u3.tick(T + 6); assert.equal(enviados.length, 2); assert.match(enviados[1], /89 %/);
  // 3. Las escrituras también cuentan; con el bot caído, el aviso espera.
  doc = null; let bot = false; const u4 = nueva({ writes: 13000 }, { connected: () => bot }); await u4.tick(T); assert.equal(enviados.length, 2); bot = true; await u4.tick(T + 1); assert.equal(enviados.length, 3);
  // 4. Día nuevo: empieza en cero y puede volver a avisar.
  const manana = T + 24 * 3600e3, d = { reads: 0 }; const u5 = nueva(d); await u5.tick(manana); assert.equal(u5.summary(manana).total.reads, 0); assert.equal(doc.alerted, 0);
  const e = { reads: 5 }; doc = { day: dia(T), reads: 9000, writes: 0, deletes: 0, alerted: 60 }; const u6 = nueva(e); await u6.tick(T); assert.equal(u6.summary(T).total.reads, 9005); assert.equal(u6.summary(manana).total.reads, 5, 'lo de ayer no pasa a hoy');
  // 5. Si la base falla, no lanza ni guarda encima de lo que no pudo leer.
  doc = { day: dia(T), reads: 7000, writes: 0, deletes: 0 }; let cae = true;
  const u7 = nueva({ reads: 1 }, { load: async () => { if (cae) throw new Error('503'); return doc; } });
  await u7.tick(T); assert.equal(doc.reads, 7000); cae = false; await u7.tick(T + 1); assert.equal(doc.reads, 7001);
  const antes = doc; const u8 = nueva({ reads: 3 }, { paused: () => true }); await u8.tick(T); assert.equal(doc, antes, 'con la cuota agotada no escribe');
  console.log('OK test-consumo-base'); process.exit(0);
})().catch((e) => { console.error('FALLO', e.stack); process.exit(1); });
