/**
 * Restauración de un respaldo cifrado (.enc) a Firestore. SEGURA POR DEFECTO:
 *  - Solo CREA documentos que no existen (precondición exists:false). Nunca sobrescribe ni reactiva fichas.
 *  - Omite baileys_auth (sesión heredada) salvo --incluir-sesion.
 *  - Destino por defecto: Firebase Emulator (FIRESTORE_EMULATOR_HOST obligatorio). Producción exige --produccion --confirmo.
 * Uso (raíz del repo, NODE_PATH=<raíz>/node_modules):
 *   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/respaldos/restaurar-respaldo.cjs <archivo.enc>"
 *   node scripts/respaldos/restaurar-respaldo.cjs <archivo.enc> --produccion --confirmo   (solo en desastre, con autorización)
 * Flags: --simular (solo cuenta), --incluir-sesion.
 */
'use strict';
const path = require('path');
const { dec } = require('./backup-lib.cjs');
const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const flag = (n) => args.includes('--' + n);
if (!file) { console.error('Falta el archivo .enc (carpeta ~/.royota-backups)'); process.exit(2); }
const emu = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
if (!emu && !(flag('produccion') && flag('confirmo'))) { console.error('Sin emulador: añadir --produccion --confirmo (solo con autorización del propietario).'); process.exit(2); }
if (!emu) {
  const fs = require('fs'), root = process.cwd();
  const f = fs.readdirSync(root).find((n) => /^fichas-royota-firebase-adminsdk.*\.json$/.test(n));
  if (!process.env.FIREBASE_SERVICE_ACCOUNT && f) process.env.FIREBASE_SERVICE_ACCOUNT = fs.readFileSync(path.join(root, f), 'utf8');
}
const fc = require(path.join(process.cwd(), 'src/services/firestore-client'));
(async () => {
  const docs = dec(file).documents.filter((d) => flag('incluir-sesion') || !/^baileys_auth\//.test(d.relPath));
  const res = { total: docs.length, creados: 0, ya_existian: 0, errores: 0 };
  if (flag('simular')) { console.log(JSON.stringify({ ...res, simulacion: true })); return; }
  const name = (rel) => fc.getDocumentResourceName(rel);
  for (let i = 0; i < docs.length; i += 100) {
    for (const d of docs.slice(i, i + 100)) {
      // Una escritura por documento: un conflicto (ya existe) no debe frenar a los demás.
      const r = await fc.commitWrites([{ update: { name: name(d.relPath), fields: d.fields }, currentDocument: { exists: false } }]);
      if (r.ok) res.creados++; else if (r.status === 409 || r.status === 412 || /ALREADY_EXISTS|FAILED_PRECONDITION/.test(JSON.stringify(r.data))) res.ya_existian++; else { res.errores++; if (res.errores > 5) { console.error('Demasiados errores, detenido. Último HTTP', r.status); console.log(JSON.stringify(res)); process.exit(1); } }
    }
  }
  console.log(JSON.stringify(res));
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
