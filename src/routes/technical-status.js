'use strict';

const { Router } = require('express');
const { authRequired, superadminRequired } = require('../middleware/auth');
const { getDb } = require('../database');
const { getDoc, getSettingsLive } = require('../services/firestore-store');
const { getWhatsAppConnectionState } = require('../services/whatsapp-bot');
const { getEffectiveWompiConfig } = require('../services/wompi-service');
const { readTechnicalStatus } = require('../services/technical-status');

const router = Router();

router.get('/', authRequired, superadminRequired, async (_req, res) => {
  const status = await readTechnicalStatus({
    backend: () => Boolean(getDb().prepare('SELECT 1').get()),
    cloud: () => getDoc('/telemetry/mikrotik'),
    whatsapp: getWhatsAppConnectionState,
    wompi: async () => {
      const [settings, config] = await Promise.all([
        getSettingsLive({ db: getDb() }), getEffectiveWompiConfig(),
      ]);
      const enabled = !['0', 0, false].includes(settings.online_purchase_active);
      return { enabled, configured: Boolean(config.publicKey), mode: config.mode };
    },
  });
  res.set('Cache-Control', 'no-store').json(status);
});

module.exports = router;
