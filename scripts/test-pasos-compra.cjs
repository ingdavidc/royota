'use strict';
/** Pasos de cada intento de compra: qué se escribe, qué se muestra, y que un fallo al escribir no afecte la compra. Sin red. */
const assert = require('node:assert/strict');
const { createSteps, describe } = require('../src/services/payment-steps');
(async () => {
  const w = []; let cae = false;
  const s = createSteps({ write: async (ref, d) => { if (cae) throw new Error('503'); w.push([ref, d]); } });
  const o = { reference: 'R1', created_at: '2026-12-27T15:00:00Z' }, espera = () => new Promise((r) => setTimeout(r, 5));
  s.mark(o, 'tapped'); s.mark(o, 'tapped'); s.mark(o, 'denied', 'WIFI_NOT_READY'); s.mark(o, 'inventado'); s.mark(null, 'tapped'); await espera();
  assert.equal(w.length, 2, 'cada paso una sola vez'); assert.equal(w[1][1].denied_reason, 'WIFI_NOT_READY');
  cae = true; assert.doesNotThrow(() => s.mark(o, 'opened')); await espera(); cae = false; s.mark(o, 'opened'); await espera(); assert.equal(w.length, 3, 'tras un fallo lo vuelve a intentar');
  s.mark({ reference: 'R2' }, 'denied', '<script>'); await espera(); assert.equal(w[3][1].denied_reason, 'OTRO');
  assert.equal(createSteps({ write: () => assert.fail('no debe escribir'), paused: () => true }).mark(o, 'tapped'), false);
  const now = Date.parse('2026-12-27T16:00:00Z'), p = { status: 'PENDING', client_mac: 'x', checkout_expires_at: '2026-12-27T15:05:00Z' }, t = 'x';
  const casos = [[{ status: 'APPROVED', voucher_code: 'x' }, {}, /con ficha/], [{ status: 'APPROVED' }, {}, /pendiente/], [{ status: 'DECLINED' }, {}, /rechazado/], [{ ...p, checkout_expires_at: '2026-12-27T16:01:00Z' }, {}, /En curso/],
    [p, null, /no hay registro/], [p, { tapped_at: t }, /no llegó al servidor/], [p, { tapped_at: t, requested_at: t }, /no alcanzó/], [p, { requested_at: t, denied_at: t, denied_reason: 'WIFI_NOT_READY' }, /WiFi no estaba listo/],
    [p, { denied_at: t, access_at: t }, /Recibió el acceso/], [p, { access_at: t, opened_at: t }, /Abrió la página/], [{ ...p, client_mac: '' }, null, /fuera del WiFi/]];
  for (const [orden, pasos, texto] of casos) assert.match(describe(orden, pasos, now), texto);
  console.log('OK test-pasos-compra'); process.exit(0);
})().catch((e) => { console.error('FALLO', e.stack); process.exit(1); });
