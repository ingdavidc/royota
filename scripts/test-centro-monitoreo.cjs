'use strict';

const assert = require('node:assert/strict');
const { readTechnicalStatus } = require('../src/services/technical-status');

(async () => {
  const time = Date.parse('2026-12-07T23:00:00Z');
  const healthy = await readTechnicalStatus({
    backend: () => true,
    cloud: async () => ({ status: 'online', lastSeen: '2026-12-07T22:59:30Z', secret: 'private' }),
    whatsapp: () => 'connected',
    wompi: async () => ({ enabled: true, configured: true, mode: 'production', secret: 'private' }),
    now: () => time,
  });
  assert.equal(healthy.backend.state, 'active');
  assert.equal(healthy.cloud.state, 'active');
  assert.equal(healthy.whatsapp.state, 'active');
  assert.deepEqual(healthy.wompi, { state: 'active', mode: 'production' });
  assert.ok(!JSON.stringify(healthy).includes('private'));
  const partial = await readTechnicalStatus({
    backend: () => true,
    cloud: async () => ({ status: 'online', lastSeen: '2026-12-07T22:58:00Z' }),
    whatsapp: () => 'qr_ready',
    wompi: () => { throw Error('configuration unavailable'); },
    now: () => time,
  });
  assert.equal(partial.backend.state, 'active');
  assert.equal(partial.cloud.state, 'inactive');
  assert.equal(partial.whatsapp.state, 'inactive');
  assert.equal(partial.wompi.state, 'unknown');
  const invalid = await readTechnicalStatus({
    backend: () => false, cloud: () => null, whatsapp: () => null,
    wompi: () => ({ enabled: true, configured: false, mode: 'sandbox' }), now: () => time,
  });
  assert.equal(invalid.backend.state, 'inactive');
  assert.equal(invalid.cloud.state, 'unknown');
  assert.equal(invalid.whatsapp.state, 'unknown');
  assert.equal(invalid.wompi.state, 'inactive');
  console.log('OK centro de monitoreo, lecturas parciales y pulso vencido');
})().catch(error => { console.error(error); process.exitCode = 1; });
