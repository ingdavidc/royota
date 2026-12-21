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
  const sales = [
    { _id: 'saleA', _updateTime: 's1', voucher_code: 'OLD111', date: '2026-12-21', amount: 3000, payment_method: 'activacion_portal' },
    { _id: 'saleB', date: '2026-12-21', amount: 5000, payment_method: 'cash', seller_id: '1' },
    { _id: 'saleC', created_at: '2026-12-15T20:00:00Z', amount: 10000, payment_method: 'wompi' },
    { _id: 'saleD', date: '2026-12-02', amount: 2000, payment_method: 'cash' },
    { _id: 'saleE', date: '2026-11-30', amount: 99999, payment_method: 'cash' },
  ];
  const state = { commits: [], ops: [], local: [], commitOk: true, salesQueries: 0 };
  return {
    state,
    deps: {
      getDoc: async (p) => docs[p] || null,
      runQuery: async (q) => {
        const f = q.where.fieldFilter;
        if (q.from[0].collectionId === 'sales') {
          state.salesQueries += f ? 0 : 1;
          if (!f) return sales; // el resumen filtra por día con el mismo criterio del panel
          return sales.filter((s) => s.voucher_code === f.value.stringValue);
        }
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
  assert.match(await say('cualquier cosa', t), /Menú de gestión/, 'en sesión nada va a la IA');

  // Fichas activas, con aviso de router sin reportarse.
  const list = await say('1', t);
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
  assert.match(await say2('si'), /Menú de gestión/, 'sin cambio pendiente, «si» solo muestra el menú');

  // Cambio válido con confirmación.
  assert.match(await say2('cambiar old111 por new222'), /1\. Sí, confirmar/);
  const done = await say2('1');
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
  assert.match(await say2('1'), /Fichas activas/, 'una confirmación solo vale una vez: «1» vuelve a ser la opción 1');
  assert.equal(s2.commits.length, 1);

  // Ficha impresa que nunca activó, por el menú paso a paso: se anula sin venta y la nueva queda disponible.
  assert.match(await say2('3'), /ficha reclamada/);
  assert.match(await say2('prnt-55'), /ficha nueva/);
  assert.match(await say2('new222'), /no tiene venta registrada/);
  assert.match(await say2('3'), /Responde \*1\* para confirmar/, 'en la confirmación otro número no ejecuta nada');
  s2.commitOk = false;
  assert.match(await say2('1'), /No se hizo ningún cambio/);
  assert.equal(s2.commits[1].length, 3);
  assert.deepEqual(Object.keys(s2.commits[1][1].fields), ['replaces_code']);
  assert.equal(s2.ops.length, 1, 'sin commit no se encola la anulación');

  // Cancelar en cada paso, confirmación vencida, salir y sesión vencida.
  await say2('3');
  assert.match(await say2('0'), /cancelado/);
  await say2('3'); await say2('PRNT55');
  assert.match(await say2('0'), /cancelado/);
  await say2('3'); await say2('PRNT55'); await say2('NEW222');
  assert.match(await say2('2'), /cancelado/);
  await say2('3'); await say2('PRNT55'); await say2('NEW222');
  assert.match(await say2('1', t + min(3)), /venció/);
  assert.match(await say2('3'), /ficha reclamada/);
  assert.match(await say2('9'), /Menú de gestión/, '9 abandona el paso y muestra el menú');
  assert.equal(s2.commits.length, 2);

  // Ventas por periodo (hoy 21/12/2026 lunes en Colombia; t = 15:36 UTC).
  assert.match(await say2('2'), /\*Ventas\* \(responde/);
  assert.match(await say2('7'), /1\. Hoy/, 'opción inválida repite el submenú');
  const hoy = await say2('1');
  assert.match(hoy, /Ventas de hoy\* \(21\/12\)/);
  assert.match(hoy, /Total: \*2\* ventas · \*\$\s?8\.000\*/);
  assert.match(hoy, /Presencial: 1/);
  const semana = await say2('2');
  assert.match(semana, /Ventas de la semana\* \(21\/12\)/, 'lunes: la semana es solo hoy');
  assert.match(semana, /Total: \*2\*/, 'excluye el martes 15 de la semana anterior');
  const mes = await say2('3');
  assert.match(mes, /Ventas del mes\* \(01\/12 al 31\/12\)/);
  assert.match(mes, /Total: \*4\* ventas · \*\$\s?20\.000\*/, 'excluye noviembre');
  assert.match(mes, /En línea: 1/);
  assert.match(mes, /para otro periodo/);
  assert.equal(s2.salesQueries, 9, 'tres consultas por periodo');
  assert.match(await say2('0'), /Menú de gestión/, '0 en ventas vuelve al menú');
  assert.match(await say2('0'), /Sesión de gestión cerrada/);
  assert.equal(await say2('1'), null, 'tras salir, los números vuelven al bot normal');
  await say2('vendedor'); await say2(PIN);
  assert.equal(await say2('activas', t + min(30)), null, 'sesión vencida vuelve al bot normal');

  // Sin PIN configurado el modo vendedor no existe.
  const off = createSellerDesk({ phones: SELLER, pinHash: '', deps });
  assert.equal(await off.handle({ phone: SELLER, text: 'vendedor', now: T0 }), null);

  console.log('OK test-whatsapp-vendedor: todas las pruebas pasaron');
})().catch((err) => { console.error(err); process.exit(1); });
