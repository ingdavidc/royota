'use strict';
// Genera el archivo .rsc de instalacion del canal B. NO guarda el secreto en el repo:
// lo toma de la variable de entorno ROYOTA_CB_SECRET y escribe el .rsc FUERA del repo (por defecto en %TEMP%).
// Uso:  node instalar.cjs --url https://royota.dctelematica.com/recovery/cmd.rsc [--latido https://hc-ping.com/<uuid>] [--intervalo 10m] [--habilitado] [--out ruta]
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const SRC = path.join(__dirname, 'royota-canal-b.src.rsc');
const esc = (s) => s.split('\\').join('\\\\').split('"').join('\\"').split('$').join('\\$').replace(/\r?\n/g, '\\n');
function fuente({ url, latido = '' }) {
  if (!/^https:\/\/[^"\s\\$]+$/.test(url)) throw new Error('url debe ser https y sin comillas/espacios');
  if (latido && !/^https:\/\/[^"\s\\$?]+$/.test(latido)) throw new Error('latido debe ser https sin parametros');
  return fs.readFileSync(SRC, 'utf8').replace('__URL__', url).replace('__LATIDO__', latido);
}
function build({ url, latido = '', secreto, intervalo = '10m', habilitado = false }) {
  if (!secreto || secreto.length < 32 || /["\s\\$]/.test(secreto)) throw new Error('secreto: minimo 32 caracteres, sin comillas/espacios/dolar/barra invertida');
  if (!/^\d+[smh]$/.test(intervalo)) throw new Error('intervalo invalido (ej. 10m)');
  const L = [
    '# ROYOTA canal B - instalacion (CONTIENE EL SECRETO: borrar este archivo del router y del PC despues de importar)',
    ':do { /system script remove [find where name~"^royota-canal-b"] } on-error={}',
    ':do { /system scheduler remove [find where name="royota-canal-b"] } on-error={}',
    `/system script add name="royota-canal-b-secreto" policy=read,write,test source="${secreto}"`,
    '/system script add name="royota-canal-b-id" policy=read,write,test source="0"',
    '# Respaldos locales del canal A (copia EXACTA de lo que hay ahora en el router)',
    '/system script add name="royota-canal-b-respaldo-sync" policy=read,write,test source=[/system script get "sync-cloud-vouchers" source]',
    '/system script add name="royota-canal-b-respaldo-sched" policy=read,write,test source=[:tostr [/system scheduler get "cloud-sync-scheduler" policy]]',
    `/system script add name="royota-canal-b" policy=read,write,test,policy source="${esc(fuente({ url, latido }))}"`,
    `/system scheduler add name="royota-canal-b" interval=${intervalo} start-time=startup policy=read,write,test,policy on-event="/system script run royota-canal-b;" disabled=${habilitado ? 'no' : 'yes'}`,
    ':log info "ROYOTA-CB instalado"',
  ];
  return L.join('\r\n') + '\r\n';
}
module.exports = { build, fuente, esc };
if (require.main === module) {
  const a = process.argv.slice(2), g = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  if (!g('--url')) { console.error('Falta --url'); process.exit(2); }
  const out = g('--out') || path.join(os.tmpdir(), 'royota-canal-b-instalar.rsc');
  if (path.resolve(out).startsWith(path.resolve(__dirname, '..', '..') + path.sep) && !process.env.ROYOTA_CB_PERMITIR_REPO) { console.error('Por seguridad el .rsc con el secreto no se escribe dentro del repo.'); process.exit(2); }
  fs.writeFileSync(out, build({ url: g('--url'), latido: g('--latido') || '', secreto: process.env.ROYOTA_CB_SECRET, intervalo: g('--intervalo') || '10m', habilitado: a.includes('--habilitado') }));
  console.log('Escrito:', out, '(contiene el secreto; no lo subas a git). Scheduler', a.includes('--habilitado') ? 'HABILITADO' : 'DESHABILITADO');
}
