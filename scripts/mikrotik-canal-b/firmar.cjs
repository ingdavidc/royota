'use strict';
// Firma una orden para el canal B. El secreto viene de ROYOTA_CB_SECRET (nunca se guarda en el repo).
//   node firmar.cjs --nuevo-secreto                      -> imprime un secreto aleatorio de 64 hex
//   node firmar.cjs --acc informar [--id N] [--out f]     -> imprime/escribe la linea firmada (id por defecto = epoch en segundos)
// Acciones permitidas: informar | reparar-sync | reiniciar-script-sync
const crypto = require('node:crypto'), fs = require('node:fs');
const ACC = ['informar', 'reparar-sync', 'reiniciar-script-sync'];
const firma = (secreto, id, acc) => crypto.createHash('sha512').update(`${secreto}|${id}|${acc}|${secreto}`).digest('hex');
const linea = (secreto, id, acc) => `# ROYOTA-RECOVERY id=${id} acc=${acc} sig=${firma(secreto, id, acc)}\n`;
module.exports = { firma, linea, ACC };
if (require.main === module) {
  const a = process.argv.slice(2), g = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  if (a.includes('--nuevo-secreto')) { console.log(crypto.randomBytes(32).toString('hex')); process.exit(0); }
  const secreto = process.env.ROYOTA_CB_SECRET, acc = g('--acc');
  if (!secreto || secreto.length < 32) { console.error('Defina ROYOTA_CB_SECRET (>=32 caracteres) en el entorno.'); process.exit(2); }
  if (!ACC.includes(acc)) { console.error('--acc debe ser uno de: ' + ACC.join(', ')); process.exit(2); }
  const id = g('--id') || String(Math.floor(Date.now() / 1000));
  if (!/^[1-9]\d{0,15}$/.test(id)) { console.error('--id debe ser entero positivo sin ceros a la izquierda'); process.exit(2); }
  const l = linea(secreto, id, acc);
  if (g('--out')) { fs.writeFileSync(g('--out'), l); console.log('Escrito', g('--out')); } else process.stdout.write(l);
}
