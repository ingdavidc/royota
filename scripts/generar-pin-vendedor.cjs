'use strict';
/**
 * Genera el valor de SELLER_PIN_HASH a partir de un PIN de gestión (mínimo 6 dígitos).
 *   node scripts/generar-pin-vendedor.cjs
 * El PIN no se guarda ni se imprime: solo se muestra el hash para pegarlo en las variables de Render.
 */
const readline = require('node:readline');
const { hashPin } = require('../src/services/whatsapp-seller');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
rl._writeToOutput = (s) => { if (!rl.muted) rl.output.write(s); };
rl.question('PIN de gestión (no se verá al escribir): ', (pin) => {
  rl.close();
  process.stdout.write('\n');
  if (!/^\d{6,12}$/.test(pin.trim())) {
    console.error('El PIN debe tener entre 6 y 12 dígitos. No se generó nada.');
    process.exit(1);
  }
  if (/^(\d)\1+$/.test(pin.trim()) || '01234567890123456789'.includes(pin.trim()) || '98765432109876543210'.includes(pin.trim())) {
    console.error('El PIN es demasiado fácil (repetido o consecutivo). No se generó nada.');
    process.exit(1);
  }
  console.log('Copia este valor en Render como SELLER_PIN_HASH:');
  console.log(hashPin(pin.trim()));
});
rl.muted = true;
