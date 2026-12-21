'use strict';
/**
 * Modo vendedor del bot de WhatsApp, con almacenamiento simulado (sin red ni Firestore).
 *   node scripts/test-whatsapp-vendedor.cjs
 */
const assert = require('node:assert/strict');
const { createSellerDesk, hashPin, verifyPin } = require('../src/services/whatsapp-seller');

const SELLER = '573001112233';
const PIN = '482915';
const T0 = Date.parse('2026-12-21T15:00:00Z');
const min = (n) => n * 60_000;

function fakeStore(now) {
  const docs = {
    '/telemetry/mikrotik': { lastSeen: '2026-12-08T09:13:30Z' },
    '/vouchers/OLD111': { _id: 'OLD111', _updateTime: 'u1', code: 'OLD111', status: 'active', plan_id: 'p1', plan_name: '1 hora', activated_at: new Date(now - min(5)).toISOString(), expires_at: new Date(now + min(55)).toISOString(), payment_method: 'activacion_portal' },
    '/vouchers/NEW222': { _id: 'NEW222', _updateTime: 'u2', code: 'NEW222', status: 'available', plan_id: 'p1' },
    '/vouchers/LATE33': { _id: 'LATE33', _updateTime: 'u3', code: 'LATE33', status: 'active', plan_id: 'p1', activated_at: new Date(now - min(20)).toISOString() },
    '/vouchers/OTHER4': { _id: 'OTHER4', _updateTime: 'u4', code: 'OTHER4', status: 'available', plan_id: 'p2' },
    '/vouchers/PRNT55': { _id: 'PRNT55', _updateTime: 'u5', code: 'PRNT55', status: 'available', plan_id: 'p1' },
  };
  const sales = [{ _id: 'saleA', _updateTime: 's1', voucher_code: 'OLD111' }];
  const state = { commits: [], ops: [], local: [], commitOk: true };
  return {
    state,
    deps: {
      getDoc: async (p) => docs[p] || null,
      runQuery: async (q) => {
        const f = q.where.fieldFilter;
        if (q.from[0].collectionId === 'sales') return sales.filter((s) => s.voucher_code === f.value.stringValue);
        return Object.values(docs).filter((d) => d.status === f.value.stringValue);
      },
      isExpired: (v, n) => Boolean(v.expires_at) && Date.parse(v.expires_at) <= n,
      commit: async (w) => { state.commits.push(w); return state.commitOk; },
      enqueueMikrotikOp: async (op) => { state.ops.push(op); return op; },
      markLocalRevoked: (c) => state.local.push(c),
    },
  };
}

(async () => {
  assert.ok(verifyPin(PIN, hashPin(PIN)));
  assert.ok(!verifyPin('000000', hashPin(PIN)));
  assert.ok(!verifyPin(PIN, 'basura'));

  const { state, deps } = fakeStore(T0);
  const desk = createSellerDesk({ phones: '3001112233, 3109998877', pinHash: hashPin(PIN), deps });
  const say = (text, now = T0, phone = SELLER) => desk.handle({ phone, text, now });

  // Números no autorizados y mensajes normales siguen el flujo del bot.
  assert.equal(await say('vendedor', T0, '573005550000'), null);
  assert.equal(await say('hola, no me conecta'), null);
  assert.equal(await say(PIN), null, 'sin pedir acceso, el PIN no abre sesión');

  // PIN incorrecto tres veces: bloqueo.
  for (let i = 0; i < 2; i++) {
    await say('vendedor');
    assert.match(await say('111111'), /PIN incorrecto. Escribe/);
  }
  await say('vendedor');
  assert.match(await say('111111'), /bloqueado por 30 minutos/);
  assert.match(await say('vendedor'), /bloqueado/);
  assert.equal(await say('hola'), null, 'bloqueado sigue pudiendo usar el bot normal');

  // Pasado el bloqueo, entra con el PIN correcto.
  const t = T0 + min(31);
  assert.match(await say('Vendedor', t), /PIN de gestión/);
  assert.match(await say(PIN, t), /PIN correcto/);
  assert.match(await say('cualquier cosa', t), /Opciones de gestión/, 'en sesión nada va a la IA');

  // Fichas activas, con aviso de router sin reportarse.
  const list = await say('activas', t);
  assert.match(list, /Fichas activas: \*2\*/);
  assert.match(list, /OLD111/);
  assert.match(list, /El router no se reporta desde/);

  // Validaciones del cambio (OLD111 fue activada hace 5 min en T0; en t ya pasaron 36).
  const { state: s2, deps: d2 } = fakeStore(t);
  const desk2 = createSellerDesk({ phones: SELLER, pinHash: hashPin(PIN), deps: d2 });
  const say2 = (text, now = t) => desk2.handle({ phone: SELLER, text, now });
  await say2('vendedor'); await say2(PIN);
  assert.match(await say2('cambiar LATE33 NEW222'), /más de 15 minutos/);
  assert.match(await say2('cambiar OLD111 OTHER4'), /mismo plan/);
  assert.match(await say2('cambiar OLD111 OLD111'), /distinta/);
  assert.match(await say2('cambiar OLD111 NOPE99'), /no está disponible/);
  assert.match(await say2('si'), /No hay un cambio pendiente/);

  // Cambio válido con confirmación.
  assert.match(await say2('cambiar old111 por new222'), /Responde \*SI\*/);
  const done = await say2('SI');
  assert.match(done, /OLD111\* quedó anulada.*NEW222/s);
  assert.match(done, /La venta se conservó/);
  const w = s2.commits[0];
  assert.equal(w.length, 4);
  assert.deepEqual(w[0].fields.status, 'revoked');
  assert.equal(w[0].updateTime, 'u1');
  assert.equal(w[1].fields.status, 'sold');
  assert.equal(w[1].fields.replaces_code, 'OLD111');
  assert.equal(w[3].path, 'sales/saleA');
  assert.equal(w[3].fields.voucher_code, 'NEW222');
  assert.deepEqual(s2.ops.map((o) => o.op_id), ['REMOVE_OLD111']);
  assert.deepEqual(s2.local, ['OLD111']);
  assert.match(await say2('si'), /No hay un cambio pendiente/, 'una confirmación solo vale una vez');

  // Ficha impresa que nunca activó: se anula sin venta y la nueva queda disponible.
  assert.match(await say2('cambiar PRNT55 NEW222'), /no tiene venta registrada/);
  s2.commitOk = false;
  assert.match(await say2('si'), /No se hizo ningún cambio/);
  assert.equal(s2.commits[1].length, 3);
  assert.deepEqual(Object.keys(s2.commits[1][1].fields), ['replaces_code']);
  assert.equal(s2.ops.length, 1, 'sin commit no se encola la anulación');

  // Cancelar, confirmación vencida y sesión vencida.
  await say2('cambiar PRNT55 NEW222');
  assert.match(await say2('no'), /cancelado/);
  await say2('cambiar PRNT55 NEW222');
  assert.match(await say2('si', t + min(3)), /No hay un cambio pendiente/);
  assert.equal(await say2('activas', t + min(30)), null, 'sesión vencida vuelve al bot normal');

  // Sin PIN configurado el modo vendedor no existe.
  const off = createSellerDesk({ phones: SELLER, pinHash: '', deps });
  assert.equal(await off.handle({ phone: SELLER, text: 'vendedor', now: T0 }), null);

  console.log('OK test-whatsapp-vendedor: todas las pruebas pasaron');
})().catch((err) => { console.error(err); process.exit(1); });
