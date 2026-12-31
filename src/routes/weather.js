'use strict';
const { Router } = require('express');
const { createWeather } = require('../services/weather');

const router = Router(), current = createWeather();
// GET /api/weather — Clima del balneario para el portal (sin datos de nadie, sin base de datos)
router.get('/', async (_req, res) => {
  let weather = null;
  try { weather = await current(); } catch (e) { console.warn('[Clima]', e.message); }
  res.setHeader('Cache-Control', weather ? 'public, max-age=300' : 'no-store');
  res.json({ weather });
});
module.exports = router;
