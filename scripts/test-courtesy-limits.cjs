'use strict';
// Tope global de cortesías (defensa contra rotación de MAC). Solo lógica en memoria. node scripts/test-courtesy-limits.cjs
const assert = require('node:assert/strict'), path = require('node:path');
process.env.COURTESY_BURST_MAX = '3'; process.env.COURTESY_DAILY_MAX = '5';
const L = require(path.join(process.cwd(), 'src/services/courtesy-limits'));
const t0 = Date.UTC(2026, 11, 6, 15, 0, 0);
for (const k of ['a', 'b', 'c']) { assert.ok(L.courtesyPeek(k, t0).ok); L.courtesyRecord(k, t0); }
assert.deepEqual(L.courtesyPeek('d', t0 + 1000), { ok: false, reason: 'COURTESY_BUSY' });
assert.ok(L.courtesyPeek('a', t0 + 1000).ok, 'una clave ya admitida (sondeo repetido) sigue pasando y no cuenta doble');
assert.ok(L.courtesyPeek('d', t0 + 11 * 60 * 1000).ok, 'pasada la ventana de 10 min vuelve a admitir');
L.courtesyRecord('d', t0 + 11 * 60 * 1000); L.courtesyRecord('e', t0 + 22 * 60 * 1000);
assert.deepEqual(L.courtesyPeek('f', t0 + 33 * 60 * 1000), { ok: false, reason: 'COURTESY_DAILY_CAP' });
assert.ok(L.courtesyPeek('f', Date.UTC(2026, 11, 7, 6, 0, 0)).ok, 'al día siguiente (Bogotá) el contador se reinicia');
console.log('OK test-courtesy-limits');
