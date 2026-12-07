'use strict';

function cloudStatus(telemetry, now) {
  const seen = telemetry && new Date(telemetry.lastSeen).getTime();
  if (!Number.isFinite(seen) || seen <= 0 || seen > now) return { state: 'unknown' };
  const online = telemetry.status === 'online' && now - seen < 120000;
  return { state: online ? 'active' : 'inactive', lastSeen: new Date(seen).toISOString() };
}

async function readTechnicalStatus({ backend, cloud, whatsapp, wompi, now = Date.now }) {
  const probes = [backend, cloud, whatsapp, wompi];
  const values = await Promise.allSettled(probes.map((probe) => Promise.resolve().then(probe)));
  const [server, sync, bot, payment] = values.map((result) => result.status === 'fulfilled' ? result.value : undefined);
  const time = now();
  return {
    checkedAt: new Date(time).toISOString(),
    backend: { state: server === true ? 'active' : server === false ? 'inactive' : 'unknown' },
    cloud: cloudStatus(sync, time),
    whatsapp: { state: bot === 'connected' ? 'active' : typeof bot === 'string' ? 'inactive' : 'unknown' },
    wompi: {
      state: payment && payment.enabled === true && payment.configured === true ? 'active'
        : payment && typeof payment.enabled === 'boolean' ? 'inactive' : 'unknown',
      mode: payment && ['production', 'sandbox', 'test'].includes(payment.mode) ? payment.mode : null,
    },
  };
}

module.exports = { readTechnicalStatus };
