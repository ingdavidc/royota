'use strict';
// Solo lectura: TODAS las colecciones y subcolecciones. Cifrado AES-256-GCM verificado. Imprime solo conteos.
// Desde la raíz del repo con NODE_PATH=node_modules.
const ROOT = process.cwd();
const { fs, path, dir, dec, enc } = require('./backup-lib.cjs');
process.env.FIREBASE_SERVICE_ACCOUNT = fs.readFileSync(path.join(ROOT, fs.readdirSync(ROOT).find((f) => /^fichas-royota-firebase-adminsdk.*\.json$/.test(f))), 'utf8');
const fc = require(path.join(ROOT, 'src/services/firestore-client'));
const post = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
(async () => {
  const documents = [];
  let cursor = null;
  for (;;) {
    const q = { from: [{ allDescendants: true }], orderBy: [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }], limit: 300 };
    if (cursor) q.startAt = { values: [{ referenceValue: cursor }], before: false };
    const r = await fc.firestoreFetch(':runQuery', post({ structuredQuery: q }));
    if (!r.ok) throw new Error(`consulta HTTP ${r.status}`);
    const page = (await r.json()).filter((x) => x.document).map((x) => x.document);
    for (const d of page) documents.push({ relPath: d.name.split('/documents/')[1], fields: d.fields || {}, updateTime: d.updateTime });
    if (page.length < 300) break;
    cursor = page[page.length - 1].name;
  }
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const name = `firestore-prod-full-${stamp}.enc`;
  enc(name, { created_at: new Date().toISOString(), documents });
  const back = dec(name).documents;
  if (JSON.stringify(back) !== JSON.stringify(documents)) throw new Error('el descifrado no coincide');
  const col = (docs) => docs.reduce((o, d) => { const k = d.relPath.split('/').filter((_, i) => i % 2 === 0).join('/'); o[k] = (o[k] || 0) + 1; return o; }, {});
  console.log(name, 'verificado, docs', back.length, JSON.stringify(col(back)));
  // Comparación con los respaldos del 5 dic (principal + complementario)
  const prev = fs.readdirSync(dir).filter((f) => /^firestore-prod-(20261205|extra-2026\d+)\.enc$/.test(f)).flatMap((f) => dec(f).documents);
  const now = new Map(back.map((d) => [d.relPath, d]));
  const st = (d) => (d?.fields.status ? fc.decodeFirestoreValue(d.fields.status) : '');
  const missing = prev.filter((d) => !now.has(d.relPath));
  const revived = prev.filter((d) => d.relPath.startsWith('vouchers/') && st(d) === 'expired' && st(now.get(d.relPath)) !== 'expired');
  const vs = back.filter((d) => d.relPath.startsWith('vouchers/')).reduce((o, d) => { o[st(d)] = (o[st(d)] || 0) + 1; return o; }, {});
  console.log('fichas por estado', JSON.stringify(vs));
  console.log('ausentes frente a respaldos previos', JSON.stringify(col(missing)), '| expiradas reactivadas', revived.length);
})().catch((e) => { console.error('ERR:', e.message); process.exitCode = 1; });
