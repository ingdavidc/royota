'use strict';
// Firma una orden del Canal B v2 (misma firma que verifica el router). El secreto viene de ROYOTA_CB_SECRET (nunca en el repo).
//   node firmar.cjs --nuevo-secreto                              -> imprime un secreto aleatorio (64 hex)
//   node firmar.cjs --acc informar [--id N] [--arg X] [--out f]   -> imprime/escribe la línea firmada (id por defecto = epoch en segundos)
// Acciones: informar | reparar-sync | reiniciar-script-sync | refrescar-respaldo | revertir-etapa5 | revertir-pago | fijar-token (con --arg)
const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path');
const cb = require(path.join(__dirname, '..', '..', 'src', 'services', 'mikrotik-canalb'));
const ACC = require(path.join(__dirname, '..', '..', 'src', 'services', 'mikrotik-canalb-script')).ACTIONS;
module.exports = { ACC, linea: cb.orderLine };
if (require.main === module) {
  const a = process.argv.slice(2), g = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  if (a.includes('--nuevo-secreto')) { console.log(crypto.randomBytes(32).toString('hex')); process.exit(0); }
  const secreto = process.env.ROYOTA_CB_SECRET, acc = g('--acc');
  if (!secreto || secreto.length < 32) { console.error('Defina ROYOTA_CB_SECRET (>=32 caracteres) en el entorno.'); process.exit(2); }
  if (!ACC.includes(acc)) { console.error('--acc debe ser uno de: ' + ACC.join(', ')); process.exit(2); }
  const id = g('--id') || String(Math.floor(Date.now() / 1000));
  let l; try { l = cb.orderLine(secreto, id, acc, g('--arg') || ''); } catch (e) { console.error(e.message); process.exit(2); }
  if (g('--out')) { fs.writeFileSync(g('--out'), l); console.log('Escrito', g('--out')); } else process.stdout.write(l);
}
