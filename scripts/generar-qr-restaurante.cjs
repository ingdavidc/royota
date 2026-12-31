'use strict';
// Hoja para imprimir con el QR que conecta al WiFi del restaurante y el código para pagar.
//   node scripts/generar-qr-restaurante.cjs "<nombre exacto del WiFi>" <código> <archivo.html>
// Con «-» en lugar del código deja el espacio para escribirlo a mano: el vendedor puede cambiarlo desde WhatsApp.
const fs = require('node:fs'), QRCode = require('qrcode');
const wifiQr = (ssid) => `WIFI:T:nopass;S:${ssid.replace(/([\\;,:"])/g, '\\$1')};;`;
const html = (x) => String(x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function hoja(ssid, code) {
  if (!ssid || Buffer.byteLength(ssid) > 32) throw new Error('El nombre del WiFi debe tener entre 1 y 32 caracteres');
  const mano = code === '-';
  if (!mano && !/^\d{4,5}$/.test(code || '')) throw new Error('El código debe tener 4 o 5 números');
  const qr = await QRCode.toString(wifiQr(ssid), { type: 'svg', errorCorrectionLevel: 'M', margin: 2 });
  return `<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8"><title>Paga aquí tu consumo</title><style>
@page { size: letter; margin: 14mm; }
body { margin: 0; color: #041921; font-family: system-ui, "Segoe UI", Arial, sans-serif; text-align: center; }
h1 { font-size: 40px; line-height: 1.1; margin: 0 0 6px; }
.sub { font-size: 21px; margin: 0 0 8px; }
.qr svg { width: 96mm; height: 96mm; }
.red { font-size: 17px; margin: 0 0 12px; }
ol { width: 165mm; margin: 0 auto 12px; padding-left: 28px; text-align: left; font-size: 21px; line-height: 1.45; }
.codigo { display: inline-block; border: 3px solid #041921; border-radius: 14px; padding: 6px 30px; font-size: 21px; }
.codigo b { display: block; font-size: 56px; line-height: 1.1; letter-spacing: 10px; }
.nota { font-size: 16px; margin-top: 12px; }
</style></head><body>
<h1>Paga aquí tu consumo</h1>
<p class="sub">3 minutos de internet gratis, solo para pagar</p>
<div class="qr">${qr}</div>
<p class="red">Si el QR no te conecta, busca el WiFi <strong>${html(ssid)}</strong></p>
<ol>
<li>Escanea el QR y acepta conectarte al WiFi.</li>
<li>Se abre el portal: en <strong>Código de ficha</strong> escribe ${mano ? 'el código de abajo' : `<strong>${code}</strong>`} y toca <strong>Conectar al Internet</strong>.</li>
<li>Toca <strong>Empezar mis 3 minutos</strong>, abre Nequi o tu banco y paga.</li>
</ol>
<div class="codigo">Código<b${mano ? ' style="width:80mm; height:24mm;"' : ''}>${mano ? '' : code}</b></div>
<p class="nota">WhatsApp y redes sociales no abren. Muestra el comprobante en la caja. Máximo 2 veces al día.</p>
</body></html>
`;
}
module.exports = { hoja, wifiQr };
if (require.main === module) {
  const [ssid, code, out] = process.argv.slice(2);
  hoja(ssid, code).then((h) => { fs.writeFileSync(out || 'qr-restaurante.html', h); console.log('Listo:', out || 'qr-restaurante.html'); }).catch((e) => { console.error(e.message); process.exit(1); });
}
