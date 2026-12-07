'use strict';
/**
 * Garantía estática: el portal del cliente (docs/index.html, que se ve SIN cortesía ni ficha) solo carga recursos de los dos
 * destinos del Walled Garden (royota.dctelematica.com y royota-bot.onrender.com) y NO usa Firebase/Google en la red al cargar.
 * Por eso retirar los comodines amplios (*.googleapis.com, *.gstatic.com, *.firebase*, *onrender.com*) no rompe el portal.
 * Planes y precios: /api/plans con respaldo local (DEFAULT_FALLBACK_PLANS) si Render no responde. Ejecutar: node scripts/test-portal-dependencias.cjs
 */
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const e5 = require(path.join(process.cwd(), 'src/services/mikrotik-etapa5'));
const html = fs.readFileSync('docs/index.html', 'utf8');
const WG = new Set(e5.WG_PORTAL_HOSTS);
// 1) Recursos cargados automáticamente (script/link/img/iframe/css url) con URL absoluta.
const auto = [];
for (const m of html.matchAll(/<(?:script|link|img|iframe|source)\b[^>]*?(?:src|href)=["'](https?:\/\/[^"']+)["']/gi)) if (!/rel=["']?(?:canonical|alternate)/i.test(m[0])) auto.push(m[1]);
for (const m of html.matchAll(/url\(["']?(https?:\/\/[^"')]+)/gi)) auto.push(m[1]);
const hostOf = (u) => new URL(u).hostname;
const bad = auto.filter((u) => !WG.has(hostOf(u)));
assert.deepEqual(bad, [], 'recursos automáticos fuera del Walled Garden: ' + bad.join(', '));
// 2) Scripts locales: sus URLs absolutas de red (config.js, portal.js).
const localJs = [...html.matchAll(/<script[^>]+src=["']\.\/(js\/[^"'?]+)/g)].map((m) => m[1]);
const NET = [];
for (const f of localJs) {
  if (/firebase-(app|auth|firestore)-compat\.js$/.test(f)) continue; // SDK de terceros minificado: solo define funciones; no se conecta sin llamadas
  if (f === 'js/firebase-db.js') continue; // librería de administración; el portal no la invoca (se verifica abajo)
  const src = fs.readFileSync(path.join('docs', f), 'utf8');
  for (const m of src.matchAll(/(?:fetch|open)\(\s*[^)]*?["'](https?:\/\/[^"']+)["']/g)) NET.push(m[1]);
  for (const m of src.matchAll(/API_BASE\s*=\s*["'](https?:\/\/[^"']+)["']/g)) NET.push(m[1]);
}
for (const u of NET) assert.ok(WG.has(hostOf(u)) || /^(localhost|127\.0\.0\.1)$/.test(hostOf(u)), 'URL de red fuera del Walled Garden en JS: ' + u);
// 3) El portal NO invoca la librería de Firestore al cargar ni al comprar/recuperar.
const portalCode = html.replace(/<script[^>]+src=[^>]*><\/script>/g, '');
assert.ok(!/FirebaseDB\.|firebase\.firestore\(|\.collection\(/.test(portalCode), 'el portal no debe usar Firestore directo');
// 4) Rutas del backend que usa el portal (crear orden, estado/recuperación de ficha, planes, ajustes, cortesía).
const used = [...portalCode.matchAll(/['"](\/api\/[a-z0-9\/_-]+)/gi)].map((m) => m[1].replace(/\/$/, ''));
const needed = ['/api/payments/wompi/create-order', '/api/payments/wompi/status', '/api/plans', '/api/settings/public', '/api/vouchers/trial/request', '/api/vouchers/trial/status', '/api/vouchers/activate', '/api/payments/wompi/whatsapp-delivery'];
for (const n of needed) assert.ok(used.some((u) => u === n || u.startsWith(n)), 'el portal usa ' + n);
// 5) Respaldo local de planes/precios si Render no responde.
assert.ok(/DEFAULT_FALLBACK_PLANS\s*=\s*\[/.test(html) && /_cachedPlans\s*=\s*DEFAULT_FALLBACK_PLANS/.test(html), 'planes de respaldo locales');
// 6) El Walled Garden del filtro de pago incluye los dos destinos del portal.
const pa = require(path.join(process.cwd(), 'src/services/mikrotik-payment-access'));
for (const h of WG) assert.ok(pa.PAYMENT_ALLOWED_HOSTS.includes(h), 'filtro de pago permite ' + h);
console.log('OK portal: recursos solo de', [...WG].join(' y '), '| sin Firestore directo | planes de respaldo locales | rutas usadas:', needed.length);
