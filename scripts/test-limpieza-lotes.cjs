// Emulator: firebase emulators:exec --project demo-royota-lab --only firestore "node scripts/test-limpieza-lotes.cjs"
'use strict';
const assert = require('assert'), { execFileSync } = require('child_process');
const root = `http://${process.env.FIRESTORE_EMULATOR_HOST}/v1/projects/demo-royota-lab/databases/(default)/documents`;
const H = { Authorization: 'Bearer owner', 'Content-Type': 'application/json' };
const put = (p, f) => fetch(`${root}/${p}`, { method: 'PATCH', headers: H, body: JSON.stringify({ fields: Object.fromEntries(Object.entries(f).map(([k, v]) => [k, typeof v === 'boolean' ? { booleanValue: v } : { stringValue: String(v) }])) }) }).then((r) => assert.ok(r.ok, p));
const exists = async (p) => (await fetch(`${root}/${p}`, { headers: H })).status === 200;
const H1 = 3600e3, iso = (ms) => new Date(Date.now() + ms).toISOString();
(async () => {
  const lotes = {
    viejo_sin_ack_1: { expires_at: iso(-30 * H1) },                         // borrar
    viejo_sin_ack_2: { expires_at: iso(-200 * H1), acked_at: '' },          // borrar (acked vacío)
    reciente_vencido: { expires_at: iso(-2 * H1) },                         // conservar (ACK tardío)
    vigente: { expires_at: iso(10 * 60e3) },                                // conservar
    conf_reciente: { expires_at: iso(-40 * H1), acked_at: iso(-39 * H1) },  // conservar (evidencia 30 d)
    conf_antiguo: { expires_at: iso(-800 * H1), acked_at: iso(-799 * H1) }, // borrar (>30 d)
  };
  for (const [id, f] of Object.entries(lotes)) await put(`sync_batches/${id}`, { batch_id: id, ...f });
  await put('vouchers/ABC123', { status: 'available', mikrotik_synced: true });
  await put('mikrotik_queue/CREATE_ZZZ999', { status: 'pending', code: 'ZZZ999' });
  await put('sales/s1', { amount: '2000' });
  const run = (...a) => execFileSync('node', ['scripts/limpiar-lotes-sync.cjs', ...a], { env: { ...process.env, FIREBASE_PROJECT_ID: 'demo-royota-lab' } }).toString();
  const sim = run(); console.log(sim.trim());
  for (const id of Object.keys(lotes)) assert.ok(await exists(`sync_batches/${id}`), 'la simulación no debe borrar ' + id);
  assert.ok(run('--ejecutar').includes('SIMULACIÓN'), '--ejecutar sin --confirmo no borra');
  console.log(run('--ejecutar', '--confirmo').trim());
  const esperado = { viejo_sin_ack_1: false, viejo_sin_ack_2: false, reciente_vencido: true, vigente: true, conf_reciente: true, conf_antiguo: false };
  for (const [id, ok] of Object.entries(esperado)) assert.strictEqual(await exists(`sync_batches/${id}`), ok, id);
  for (const p of ['vouchers/ABC123', 'mikrotik_queue/CREATE_ZZZ999', 'sales/s1']) assert.ok(await exists(p), p + ' intacto');
  assert.ok(run('--ejecutar', '--confirmo').includes('BORRADOS 0'), 'idempotente');
  console.log('OK limpieza selectiva: 3 borrados, 3 conservados, fichas/cola/ventas intactas, idempotente');
})().catch((e) => { console.error('FALLO', e.message); process.exitCode = 1; });
