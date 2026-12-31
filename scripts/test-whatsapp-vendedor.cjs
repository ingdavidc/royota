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
    { _id: 'saleF', date: '2026-12-21', amount: 7000, payment_method: 'wompi_nequi' },
    { _id: 'saleG', date: '2026-12-21', amount: 6000, payment_method: 'WOMPI_CARD', seller_id: '1' },
    { _id: 'saleH', date: '2026-12-21', amount: 4000, payment_method: 'whatsapp_bot' },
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

/** Estado de una ficha: lista, en uso, vencida, anulada, sin confirmar en el router e inexistente. */
async function estadoDeFicha() {
  const { deps } = fakeStore(T0), iso = (m) => new Date(T0 + min(m)).toISOString(), base = { plan_name: '5 Horas Basico', plan_id: 'p1' }; let caida = false, lecturas = 0;
  const docs = {
    LISTA1: { status: 'available' }, NUEVA1: { status: 'available', mikrotik_synced: false }, VEND01: { status: 'sold', payment_method: 'wompi_nequi', customer_phone: '573000000000', mikrotik_synced: true },
    ENUSO1: { status: 'active', activated_at: iso(-60), expires_at: iso(240), mac_address: 'AA:BB:CC:DD:EE:FF', payment_method: 'wompi_nequi' }, PASADA: { status: 'active', activated_at: iso(-400), expires_at: iso(-100) },
    VENCI1: { status: 'expired', activated_at: '2026-12-21T04:30:00Z', expires_at: '2026-12-21T05:00:00Z', expired_at: iso(-1) }, ANULA1: { status: 'revoked', revoked_at: iso(-10), replaced_by_code: 'LISTA1' }, RARA01: { status: 'reserved' }, 'WSP-ABC123': { status: 'available' },
  };
  deps.getDoc = async (p) => { if (p === '/telemetry/mikrotik') return { lastSeen: iso(0) }; lecturas += 1; if (caida) throw new Error('Quota exceeded.'); const k = decodeURIComponent(p.replace('/vouchers/', '')); return docs[k] ? { _id: k, code: k, ...base, ...docs[k] } : null; };
  const desk = createSellerDesk({ phones: `${SELLER},3109998877`, pinHash: hashPin(PIN), deps }), di = (text, phone = '573109998877') => desk.handle({ phone, text, now: T0 });
  assert.equal(await di('estado LISTA1'), null, 'sin sesión no responde'); assert.equal(lecturas, 0);
  await di('vendedor'); const m = await di(PIN); assert.match(m, /4\. Estado de una ficha/); assert.doesNotMatch(m, /Vendedores/); assert.match(await di('7'), /Menú de gestión/, 'solo el administrador entra a Vendedores');
  assert.match(await di('4'), /Escribe el código/);
  assert.match(await di('lista1'), /LISTA1\* · 5 Horas Basico\n✅ \*Lista para activar\*/); assert.match(await di('nueva1'), /Todavía no está lista/); assert.match(await di('VEND 01'), /Lista para activar/);
  const uso = await di('enuso1'); assert.match(uso, /En uso\*: le quedan 4 h\.\nActivada: 21\/12 a las 09:00\nVence: 21\/12 a las 14:00/);
  assert.match(await di('pasada'), /Vencida\*[^]*Activada: 21\/12 a las 03:20\nVenció: 21\/12 a las 08:20/); assert.match(await di('venci1'), /Activada: 20\/12 a las 23:30\nVenció: 21\/12 a las 00:00/, 'cambio de día en hora de Colombia');
  assert.match(await di('anula1'), /Anulada\* el 21\/12 a las 09:50[^]*cambió por la ficha \*LISTA1\*[^]*Nunca se activó/); assert.match(await di('rara01'), /No se puede usar[^]*reserved/); assert.match(await di('wsp-abc123'), /Lista para activar/);
  assert.match(await di('NADA99'), /No encontré/); lecturas = 0; for (const x of ['7', 'a/b/c1', '../sales/x', 'hola, ¿cómo estás?']) assert.match(await di(x), /no es válido/); assert.equal(lecturas, 0, 'lo inválido no gasta consultas');
  for (const x of [uso, await di('vend01')]) assert.doesNotMatch(x, /wompi|línea|5730000|AA:BB/i, 'ni pago en línea ni datos del cliente');
  caida = true; assert.match(await di('lista1'), /No pude consultar la ficha/); caida = false; assert.match(await di('0'), /Menú de gestión/); assert.match(await di('estado enuso1'), /En uso/); assert.match(await di('1'), /Fichas activas/, 'fuera del paso, los números son del menú');
  await di('4'); assert.match(await di('9'), /Menú de gestión/); await di('vendedor', SELLER); assert.match(await di(PIN, SELLER), /4\. Estado de una ficha\n5\. Código del restaurante\n6\. Ficha de emergencia\n7\. Vendedores/);
}

/** Fichas de emergencia: confirmación, tope, espera del router y aviso al administrador. */
async function deEmergencia() {
  const VEND = '573109998877', { deps } = fakeStore(T0), creadas = [], avisos = []; let vivo = true, listo = true, usadas = 0, tope = 20, falla = false;
  const planes = [{ id: 'a', name: '1 Hora Basico', price: 2000 }, { id: 'b', name: '5 Horas Premium', price: 8000 }];
  deps.getDoc = async (p) => (p === '/telemetry/mikrotik' ? { lastSeen: new Date(vivo ? T0 : T0 - min(20)).toISOString() } : null);
  deps.emergency = {
    MAX_LIMIT: 50, usage: async () => { if (falla) throw new Error('Quota exceeded.'); return { limit: tope, used: usadas }; }, plansForSale: async () => planes, waitReady: async () => listo,
    create: async ({ plan, by }) => { if (usadas >= tope) return { full: true, limit: tope }; creadas.push([plan.id, by]); return { code: 'EABC23' + creadas.length, used: ++usadas, limit: tope }; }, setLimit: async ({ limit }) => { tope = limit; return true; },
  };
  const desk = createSellerDesk({ phones: `${SELLER},${VEND}`, pinHash: hashPin(PIN), deps, notify: async (a, m) => { avisos.push([a, m]); } }), di = (text, phone = VEND, now = T0) => desk.handle({ phone, text, now });
  assert.equal(await di('emergencia'), null, 'sin sesión no existe'); await di('vendedor'); assert.match(await di(PIN), /6\. Ficha de emergencia\n0\. Salir/);
  const lista = await di('6'); assert.match(lista, /Hoy van 0 de 20[^]*1\. 1 Hora Basico · \$2\.000\n2\. 5 Horas Premium · \$8\.000/); assert.doesNotMatch(lista, /tope/i, 'el vendedor no cambia el tope');
  assert.match(await di('tope 50'), /número del plan/); assert.equal(tope, 20); assert.match(await di('8'), /número del plan/); assert.match(await di('2'), /5 Horas Premium[^]*cobrar \*\$8\.000/); assert.match(await di('hola'), /Responde \*1\*/); assert.match(await di('2'), /No se creó ninguna/); assert.equal(creadas.length, 0);
  await di('6'); await di('1'); const da = await di('1'); assert.match(da, /Código: \*EABC231\*[^]*1 Hora Basico[^]*\$2\.000[^]*solo hoy[^]*1 de 20/); assert.deepEqual(creadas, [['a', VEND]]);
  assert.match(await di('1'), /[Ff]ichas activas/, 'repetir el 1 no crea otra'); assert.equal(creadas.length, 1); assert.equal(avisos.length, 1); assert.equal(avisos[0][0], SELLER); assert.match(avisos[0][1], /1 Hora Basico[^]*1 de 20/); assert.doesNotMatch(avisos[0][1], /EABC/);
  listo = false; await di('6'); await di('2'); const espera = await di('1'); assert.match(espera, /No cobres aún/); assert.doesNotMatch(espera, /EABC/, 'sin confirmación del router no se da el código'); assert.match(await di('1'), /No cobres aún/); assert.match(await di('0'), /pendiente/);
  await di('9'); listo = true; assert.match(await di('6'), /EABC232/, 'al volver recibe la misma ficha'); assert.equal(creadas.length, 2);
  vivo = false; await di('6'); await di('1'); assert.match(await di('1'), /router no se está reportando[^]*No creé nada/); assert.equal(creadas.length, 2); vivo = true;
  await di('6'); await di('1'); assert.match(await di('1', VEND, T0 + min(3)), /venció/); assert.equal(creadas.length, 2);
  usadas = 20; assert.match(await di('6'), /las 20 fichas[^]*Habla con el administrador/); falla = true; assert.match(await di('6'), /No pude completar/); falla = false; assert.match(await di('9'), /Menú de gestión/);
  await di('vendedor', SELLER); assert.match(await di(PIN, SELLER), /6\. Ficha de emergencia\n7\. Vendedores/); assert.match(await di('6', SELLER), /Tope diario: 20/); assert.match(await di('tope 51', SELLER), /más alto es 50/); assert.match(await di('tope 30', SELLER), /\*30\*/); assert.equal(tope, 30);
  await di('6', SELLER); await di('1', SELLER); assert.match(await di('1', SELLER), /21 de 30/); assert.equal(avisos.length, 2, 'al administrador no se le avisa lo que él mismo pide');
  await di('6', SELLER); await di('tope 0', SELLER); assert.match(await di('6'), /están apagadas/);
}

/** Quien usa nombre de usuario en WhatsApp no muestra su número (caso real del 25-dic-2026): solo llega su identificador (LID). */
async function sinNumero() {
  const LID = '444555666', ADMIN = SELLER, FIJO = '573109998877', { deps } = fakeStore(T0), guardados = new Map(); let caida = false, consultas = 0;
  const falla = () => { if (caida) throw Object.assign(new Error('Quota exceeded.'), { status: 429 }); };
  Object.assign(deps, { listAccess: async () => { falla(); return [...guardados].map(([_id, x]) => ({ _id, ...x })); }, saveAccess: async (id, x) => { falla(); guardados.set(id, x); }, removeAccess: async (id) => { falla(); guardados.delete(id); } });
  const nuevo = (lookupLids) => createSellerDesk({ phones: '3001112233,3109998877', pinHash: hashPin(PIN), deps, lookupLids });
  const anonimo = (desk, lid = LID, name = 'Persona *Uno*') => (text, now = T0) => desk.handle({ phone: '', lid, name, text, now });

  // 1. WhatsApp responde el identificador de un número de la lista: entra directo, sin códigos ni consultas repetidas.
  let desk = nuevo(async (phones) => { consultas += 1; assert.deepEqual(phones, [ADMIN, FIJO]); return [{ phone: FIJO, lid: LID }]; }), dice = anonimo(desk);
  assert.equal(await dice('hola, quiero internet'), null); assert.equal(consultas, 0, 'un cliente normal no genera consultas');
  assert.match(await dice('Vendedor'), /PIN de gestión/); assert.match(await dice(PIN), /PIN correcto/); assert.doesNotMatch(await dice('9'), /7\. Vendedores/, 'solo el primer número autoriza a otros');
  assert.match(await dice('1'), /Fichas activas/); assert.equal(consultas, 1);

  // 2. No se pudo saber: recibe un código, su PIN no llega a la IA y el administrador lo autoriza desde su menú.
  for (const mudo of [async () => [], async () => { throw new Error('sin conexión'); }, async () => [{ phone: '573200000000', lid: LID }]]) {
    guardados.clear(); desk = nuevo(mudo); dice = anonimo(desk); const jefe = (text, now = T0) => desk.handle({ phone: ADMIN, text, now });
    const aviso = await dice('vendedor'), codigo = /\*(\d{4})\*/.exec(aviso)[1]; assert.match(aviso, /no tiene permiso/); assert.ok((await dice('vendedor')).includes(codigo), 'el código no cambia al insistir');
    assert.match(await dice(PIN), /Todavía no tienes permiso/); assert.match(await dice(codigo), /Todavía no tienes permiso/); assert.equal(await dice('¿cuánto vale una ficha?'), null);
    assert.equal(await anonimo(desk, '777')('caseta'), null, 'un cliente que pregunta por la caseta sigue con el bot normal');
    await jefe('vendedor'); assert.match(await jefe(PIN), /7\. Vendedores/); assert.match(await jefe('7'), /Autorizar un WhatsApp nuevo/); assert.match(await jefe('1'), /código de 4 números/);
    assert.match(await jefe(codigo === '1000' ? '1001' : '1000'), /no existe o ya venció/); const pregunta = await jefe(codigo); assert.match(pregunta, /con nombre \*Persona Uno\*/); assert.equal(guardados.size, 0, 'sin confirmar no se autoriza');
    assert.match(await jefe('1'), /ya puede entrar/); assert.equal(guardados.size, 1); assert.ok(!JSON.stringify([...guardados]).includes(LID), 'el identificador se guarda cifrado');
    assert.match(await dice('vendedor'), /PIN de gestión/); assert.match(await dice(PIN), /PIN correcto/); assert.match(await dice('2'), /\*Ventas\*/);
    assert.match(await anonimo(desk, '888')('vendedor'), /no tiene permiso/, 'otra persona no hereda el permiso');
    // Tras un reinicio del servidor sigue autorizado; al quitarlo, sale enseguida.
    const otro = nuevo(mudo), dice2 = anonimo(otro), jefe2 = (text) => otro.handle({ phone: ADMIN, text, now: T0 }); assert.match(await dice2('vendedor'), /PIN de gestión/); assert.match(await dice2(PIN), /PIN correcto/);
    await jefe2('vendedor'); await jefe2(PIN); await jefe2('7'); assert.match(await jefe2('2'), /1\. Persona Uno/); assert.match(await jefe2('7'), /uno de los números/); assert.match(await jefe2('1'), /ya no puede entrar/); assert.equal(guardados.size, 0);
    assert.equal(await dice2('1'), null, 'su sesión abierta se cierra'); assert.match(await dice2('vendedor'), /no tiene permiso/);
  }

  // 3. Códigos vencidos, PIN fallido y base de datos sin cuota.
  desk = nuevo(async () => []); dice = anonimo(desk); const jefe = (text, now = T0) => desk.handle({ phone: ADMIN, text, now }), viejo = /\*(\d{4})\*/.exec(await dice('vendedor'))[1], luego = T0 + 13 * 60 * min(1);
  await jefe('vendedor', luego); await jefe(PIN, luego); await jefe('7', luego); await jefe('1', luego); assert.match(await jefe(viejo, luego), /ya venció/); assert.match(await jefe('0', luego), /\*Vendedores\*/); assert.match(await jefe('0', luego), /Menú de gestión/);
  const fresco = /\*(\d{4})\*/.exec(await dice('vendedor', luego))[1]; caida = true; await jefe('7', luego); await jefe('1', luego); await jefe(fresco, luego); assert.match(await jefe('1', luego), /No pude cambiar los permisos/); assert.equal(guardados.size, 0);
  assert.match(await anonimo(nuevo(async () => []))('vendedor'), /No puedo revisar los permisos/); caida = false; await jefe('7', luego); await jefe('1', luego); await jefe(fresco, luego); assert.match(await jefe('1', luego), /ya puede entrar/);
  await dice('vendedor', luego); for (let i = 0; i < 3; i++) { assert.match(await dice('000000', luego), /PIN incorrecto/); if (i < 2) await dice('vendedor', luego); } assert.match(await dice('vendedor', luego), /bloqueado/);
}

/** Con la librería real de WhatsApp, sin red: de un usuario sin número visible solo llega el identificador. */
async function loQueLlega() {
  const { decodeMessageNode } = await import('../node_modules/@whiskeysockets/baileys/lib/Utils/decode-wa-message.js'), { lidUser, resolveSenderPhone } = require('../src/services/whatsapp-bot');
  const llave = (attrs) => decodeMessageNode({ tag: 'message', attrs: { id: 'X', t: '1', type: 'text', ...attrs }, content: [] }, '573000000001@s.whatsapp.net', '999@lid').fullMessage.key;
  const a = llave({ from: '111222333:4@lid', sender_pn: '573001112233@s.whatsapp.net' }), b = llave({ from: '444555666@lid' });
  assert.equal(await resolveSenderPhone(null, a.remoteJid, a.remoteJidAlt), SELLER); assert.equal(lidUser(a.remoteJid), '111222333');
  assert.equal(await resolveSenderPhone(null, b.remoteJid, b.remoteJidAlt), ''); assert.equal(lidUser(b.remoteJid), '444555666'); assert.equal(lidUser('573001112233@s.whatsapp.net'), '');
}

/** Código del restaurante: cualquier vendedor con PIN lo ve y lo cambia, con confirmación. */
async function codigoRestaurante() {
  const { deps } = fakeStore(T0); let codigo = '4821', activo = true, falla = false, choca = false; const cambios = [];
  deps.meal = { mealEnabled: () => activo, currentMealCode: async () => { if (falla) throw new Error('Quota exceeded.'); return codigo; }, changeMealCode: async (x) => { if (choca) return false; cambios.push(x); codigo = x.code; return true; } };
  const desk = createSellerDesk({ phones: `${SELLER},3109998877`, pinHash: hashPin(PIN), deps }), di = (text) => desk.handle({ phone: '573109998877', text, now: T0 });
  assert.equal(await di('5'), null, 'sin PIN no responde'); await di('vendedor'); assert.match(await di(PIN), /5\. Código del restaurante\n6\. Ficha de emergencia\n0\. Salir/);
  assert.match(await di('5'), /actual del restaurante: \*4821\*/); for (const x of ['abc', '123', '48210', '12.4']) assert.match(await di(x), /4 números/); assert.match(await di('4821'), /ya es el código actual/);
  await di('5'); assert.match(await di('5830'), /será \*5830\*[^]*dejará de servir/); assert.equal(codigo, '4821', 'sin confirmar no cambia'); assert.match(await di('hola'), /Responde \*1\*/); assert.match(await di('2'), /no cambió/); assert.equal(codigo, '4821');
  await di('5'); await di('5830'); assert.match(await di('0'), /no cambió/); await di('5'); await di('5830'); assert.match(await di('9'), /Menú de gestión/); assert.match(await di('1'), /Fichas activas/, 'tras salir, 1 no confirma'); assert.equal(cambios.length, 0);
  await di('5'); await di('5830'); assert.match(await di('1'), /ahora es \*5830\*/); assert.deepEqual([cambios.length, cambios[0].code, cambios[0].by], [1, '5830', '573109998877']);
  choca = true; await di('5'); await di('7711'); assert.match(await di('1'), /al mismo tiempo/); falla = true; assert.match(await di('5'), /No pude consultar o cambiar/); assert.match(await di('1'), /Fichas activas/); activo = false; assert.match(await di('5'), /está apagado/);
}

(async () => {
  await codigoRestaurante();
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
  assert.match(hoy, /Fichas en efectivo: \*2\* · \*\$\s?8\.000\*/, 'sin las compras en línea');
  const semana = await say2('2');
  assert.match(semana, /Ventas de la semana\* \(21\/12\)/, 'lunes: la semana es solo hoy');
  assert.match(semana, /efectivo: \*2\*/, 'excluye el martes 15 de la semana anterior');
  const mes = await say2('3');
  assert.match(mes, /Ventas del mes\* \(01\/12 al 31\/12\)/);
  assert.match(mes, /Fichas en efectivo: \*3\* · \*\$\s?10\.000\*/, 'excluye noviembre y las compras en línea');
  for (const m of [hoy, semana, mes]) assert.doesNotMatch(m, /en línea|wompi|sin clasificar/i, 'el vendedor no se entera de las compras en línea');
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

  await estadoDeFicha();
  await sinNumero();
  await loQueLlega();
  await deEmergencia();
  console.log('OK test-whatsapp-vendedor: todas las pruebas pasaron');
})().catch((err) => { console.error(err); process.exit(1); });
