/**
 * Limpieza selectiva de la colección sync_batches (Firestore).
 *
 * Borra SOLO lotes SYNC sin valor operativo:
 *   - sin confirmar (acked_at ausente/nulo) y vencidos hace más de 24 h;
 *   - confirmados hace más de 30 días.
 * Conserva: lotes vigentes (aún pueden recibir su ACK), lotes vencidos hace menos de 24 h
 * (aún aceptan ACK tardío) y lotes confirmados en los últimos 30 días (evidencia).
 * NUNCA toca vouchers, sales, mikrotik_queue ni otras colecciones: los lotes no deciden qué se entrega
 * (eso lo decide mikrotik_synced en cada ficha y la cola), así que borrarlos no puede provocar reenvíos.
 *
 * Uso (desde la raíz del repo, NODE_PATH=<raíz>/node_modules):
 *   node scripts/limpiar-lotes-sync.cjs                       → SIMULACIÓN (solo conteos agregados, ~3 lecturas)
 *   node scripts/limpiar-lotes-sync.cjs --ejecutar --confirmo → borra (lee solo los lotes a borrar y los elimina)
 * Credenciales: FIREBASE_SERVICE_ACCOUNT (variable o archivo *-firebase-adminsdk-*.json de la raíz) o FIRESTORE_EMULATOR_HOST.
 * Presupuesto: N lecturas + N eliminaciones (N = lotes a borrar). Máx. 2.000 por ejecución; repetir otro día si hay más.
 */
'use strict';
const fs = require('fs'), path = require('path');
const ROOT = process.cwd();
if (!process.env.FIRESTORE_EMULATOR_HOST && !process.env.FIREBASE_SERVICE_ACCOUNT) {
  const f = fs.readdirSync(ROOT).find((n) => /^fichas-royota-firebase-adminsdk.*\.json$/.test(n));
  if (f) process.env.FIREBASE_SERVICE_ACCOUNT = fs.readFileSync(path.join(ROOT, f), 'utf8');
}
const fc = require(path.join(ROOT, 'src/services/firestore-client'));
const MAX = 2000, HORA = 3600 * 1000;
const ejecutar = process.argv.includes('--ejecutar') && process.argv.includes('--confirmo');
const post = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const cutUnacked = iso(now - 24 * HORA);   // expires_at anterior a esto y sin ACK
const cutAcked = iso(now - 30 * 24 * HORA); // acked_at anterior a esto

const str = (v) => ({ stringValue: v });
const fieldFilter = (f, op, v) => ({ fieldFilter: { field: { fieldPath: f }, op, value: v } });
const agg = async (where) => {
  const q = { from: [{ collectionId: 'sync_batches' }] }; if (where) q.where = where;
  const r = await fc.firestoreFetch(':runAggregationQuery', post({ structuredAggregationQuery: { structuredQuery: q, aggregations: [{ alias: 'n', count: {} }] } }));
  if (!r.ok) throw new Error('conteo HTTP ' + r.status);
  return Number((await r.json())[0].result.aggregateFields.n.integerValue);
};
// Lotes sin ACK: acked_at es nulo o ausente. Firestore no filtra "ausente", así que se cuenta: vencidos - vencidos con acked_at > ''
const vencidos = () => fieldFilter('expires_at', 'LESS_THAN', str(cutUnacked));
const confirmados = () => fieldFilter('acked_at', 'GREATER_THAN', str(''));
const antiguosConf = () => ({ compositeFilter: { op: 'AND', filters: [confirmados(), fieldFilter('acked_at', 'LESS_THAN', str(cutAcked))] } });

(async () => {
  const total = await agg(null);
  const venc = await agg(vencidos());
  const vencConf = await agg({ compositeFilter: { op: 'AND', filters: [vencidos(), confirmados()] } });
  const confViejos = await agg(antiguosConf());
  const sinAck = venc - vencConf;
  console.log(JSON.stringify({ total, vencidos_mas_24h: venc, de_ellos_confirmados: vencConf, a_borrar_sin_ack: sinAck, a_borrar_confirmados_mas_30d: confViejos, se_conservan: total - sinAck - confViejos }));
  if (!ejecutar) { console.log('SIMULACIÓN: no se borró nada. Para borrar: --ejecutar --confirmo'); return; }

  const candidatos = new Map();
  const leer = async (where, campo) => {
    let cursor = null;
    for (;;) {
      const q = { from: [{ collectionId: 'sync_batches' }], where, orderBy: [{ field: { fieldPath: campo }, direction: 'ASCENDING' }, { field: { fieldPath: '__name__' }, direction: 'ASCENDING' }], limit: 300 };
      if (cursor) q.startAt = { values: [cursor.valor, { referenceValue: cursor.name }], before: false };
      const r = await fc.firestoreFetch(':runQuery', post({ structuredQuery: q }));
      if (!r.ok) throw new Error('consulta HTTP ' + r.status);
      const page = (await r.json()).filter((x) => x.document).map((x) => x.document);
      for (const d of page) candidatos.set(d.name, d.fields || {});
      if (page.length < 300 || candidatos.size >= MAX) return;
      const ult = page[page.length - 1];
      cursor = { name: ult.name, valor: ult.fields[campo] };
    }
  };
  await leer(vencidos(), 'expires_at');
  // Revalidar cada lote leído con la regla completa (nunca borrar por suposición)
  const borrar = [];
  for (const [name, f] of candidatos) {
    const acked = f.acked_at?.stringValue;
    if (!acked && (f.expires_at?.stringValue || '9') < cutUnacked) borrar.push(name);
    else if (acked && acked < cutAcked) borrar.push(name);
  }
  await leer(antiguosConf(), 'acked_at');
  for (const [name, f] of candidatos) {
    const acked = f.acked_at?.stringValue;
    if (acked && acked < cutAcked && !borrar.includes(name)) borrar.push(name);
  }
  const lote = borrar.slice(0, MAX);
  let borrados = 0;
  for (let i = 0; i < lote.length; i += 100) {
    const writes = lote.slice(i, i + 100).map((name) => ({ delete: name, currentDocument: { exists: true } }));
    const res = await fc.commitWrites(writes);
    if (!res.ok) { console.error('commit HTTP', res.status, '— detenido tras', borrados); process.exitCode = 1; return; }
    borrados += writes.length;
  }
  console.log('BORRADOS', borrados, 'lotes. Restantes por borrar en otra ejecución:', Math.max(0, borrar.length - lote.length));
})().catch((e) => { console.error('ERR', e.message); process.exitCode = 1; });
