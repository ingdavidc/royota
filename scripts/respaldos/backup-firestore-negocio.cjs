'use strict';
// Respaldo rutinario de NEGOCIO (solo lectura). Excluye baileys_auth (~1.200 docs heredados sin uso: la sesion vive en baileys_auth_bundle)
// y consulta cada coleccion por separado (nunca "todos los descendientes"). Limite: 1 por periodo salvo --forzar.
// Uso (raiz del repo, NODE_PATH=node_modules): node backup-firestore-negocio.cjs [--forzar] [--semanal]
//   diario  : negocio sin baileys_auth*  (~740 lecturas)
//   semanal : negocio + baileys_auth_bundle (~745 lecturas); el heredado baileys_auth ya esta en respaldos anteriores
const ROOT = process.cwd();
const { fs, path, dir, dec, enc } = require('./backup-lib.cjs');
const forzar = process.argv.includes('--forzar'), semanal = process.argv.includes('--semanal');
const prefijo = semanal ? 'firestore-prod-semanal-' : 'firestore-prod-negocio-';
const horasMin = semanal ? 6 * 24 : 20;
const previos = fs.readdirSync(dir).filter((f) => f.startsWith(prefijo)).sort();
if (previos.length && !forzar) {
  const edadH = (Date.now() - fs.statSync(path.join(dir, previos[previos.length - 1])).mtimeMs) / 3600000;
  if (edadH < horasMin) { console.log(`Omitido: el ultimo respaldo (${previos[previos.length - 1]}) tiene ${edadH.toFixed(1)} h (< ${horasMin} h). Use --forzar si es imprescindible.`); process.exit(0); }
}
if (!process.env.FIRESTORE_EMULATOR_HOST) process.env.FIREBASE_SERVICE_ACCOUNT = fs.readFileSync(path.join(ROOT, fs.readdirSync(ROOT).find((f) => /^fichas-royota-firebase-adminsdk.*\.json$/.test(f))), 'utf8');
const fc = require(path.join(ROOT, 'src/services/firestore-client'));
const post = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const EXCLUIDAS = new Set(['baileys_auth', ...(semanal ? [] : ['baileys_auth_bundle'])]);
(async () => {
  const ref = fs.readdirSync(dir).filter((f) => /^firestore-prod-full-/.test(f)).sort().pop();
  if (!ref) throw new Error('sin respaldo completo de referencia para conocer las colecciones');
  const cols = [...new Set(dec(ref).documents.map((d) => d.relPath.split('/')[0]))].filter((c) => !EXCLUIDAS.has(c)).sort();
  const documents = [];
  for (const col of cols) {
    let cursor = null;
    for (;;) {
      const q = { from: [{ collectionId: col }], orderBy: [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }], limit: 300 };
      if (cursor) q.startAt = { values: [{ referenceValue: cursor }], before: false };
      const r = await fc.firestoreFetch(':runQuery', post({ structuredQuery: q }));
      if (!r.ok) throw new Error(`consulta ${col} HTTP ${r.status}`);
      const page = (await r.json()).filter((x) => x.document).map((x) => x.document);
      for (const d of page) documents.push({ relPath: d.name.split('/documents/')[1], fields: d.fields || {}, updateTime: d.updateTime });
      if (page.length < 300) break;
      cursor = page[page.length - 1].name;
    }
  }
  const name = `${prefijo}${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}.enc`;
  enc(name, { created_at: new Date().toISOString(), tipo: semanal ? 'semanal' : 'negocio', excluidas: [...EXCLUIDAS], documents });
  if (JSON.stringify(dec(name).documents) !== JSON.stringify(documents)) throw new Error('el descifrado no coincide');
  const conteo = documents.reduce((o, d) => { const k = d.relPath.split('/')[0]; o[k] = (o[k] || 0) + 1; return o; }, {});
  console.log(name, 'verificado | docs', documents.length, '(~lecturas', documents.length + cols.length, ')', JSON.stringify(conteo));
})().catch((e) => { console.error('ERR:', e.message); process.exitCode = 1; });
