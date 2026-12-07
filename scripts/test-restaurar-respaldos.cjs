'use strict';
/**
 * Recuperabilidad de los respaldos EXISTENTES, SIN tocar producción: cada .enc (los más recientes) se descifra y se restaura en el
 * Firebase Emulator con la herramienta oficial (solo crea, nunca sobrescribe). Comprueba: descifrado íntegro, restauración completa
 * (creados == total sin baileys_auth), idempotencia (2.ª pasada: todo "ya existía") y que el contenido restaurado coincide.
 *   firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-restaurar-respaldos.cjs"
 */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { spawnSync } = require('node:child_process');
assert.ok(process.env.FIRESTORE_EMULATOR_HOST, 'FIRESTORE_EMULATOR_HOST requerido (solo emulador)');
const { dec, dir } = require(path.join(process.cwd(), 'scripts/respaldos/backup-lib.cjs'));
const fc = require(path.join(process.cwd(), 'src/services/firestore-client'));
const lista = fs.readdirSync(dir).filter((f) => /^firestore-prod-(full|negocio)-.*\.enc$/.test(f)).sort();
const elegidos = [lista.filter((f) => /full/.test(f)).pop(), lista.filter((f) => /negocio/.test(f)).pop()].filter(Boolean);
assert.ok(elegidos.length >= 1, 'hay respaldos');
(async () => {
  for (const f of elegidos) {
    const docs = dec(f).documents.filter((d) => !/^baileys_auth\//.test(d.relPath));
    const run = () => { const r = spawnSync(process.execPath, ['scripts/respaldos/restaurar-respaldo.cjs', f], { encoding: 'utf8', env: { ...process.env } }); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout.trim().split('\n').pop()); };
    const r1 = run();
    assert.equal(r1.total, docs.length); assert.equal(r1.errores, 0); assert.ok(r1.creados + r1.ya_existian === docs.length, JSON.stringify(r1));
    const r2 = run(); assert.equal(r2.creados, 0, 'idempotente: no vuelve a crear'); assert.equal(r2.ya_existian, docs.length);
    // Muestra de contenido: 25 documentos al azar coinciden campo a campo con el respaldo.
    const muestra = docs.filter((_, i) => i % Math.max(1, Math.floor(docs.length / 25)) === 0).slice(0, 25);
    for (const d of muestra) {
      const got = await fc.firestoreFetch('/' + d.relPath.split('/').map(encodeURIComponent).join('/')); assert.ok(got.ok, 'existe ' + d.relPath.split('/')[0]);
      const j = await got.json(); assert.deepEqual(j.fields || {}, d.fields || {}, 'contenido igual en ' + d.relPath.split('/')[0]);
    }
    const porColeccion = docs.reduce((o, d) => { const k = d.relPath.split('/')[0]; o[k] = (o[k] || 0) + 1; return o; }, {});
    console.log(`OK ${f}: ${docs.length} documentos descifrados y restaurados en el emulador (idempotente, ${muestra.length} muestras idénticas)`, JSON.stringify(porColeccion));
  }
  console.log('OK test-restaurar-respaldos (solo emulador; producción no se toca)'); process.exit(0);
})().catch((e) => { console.error('FALLO:', e.message); process.exit(1); });
