'use strict';
// Copia en la nube de las reglas del cortafuegos y su reposición si un apagón las borra. Sin red ni emulador: node scripts/test-reglas-nube.cjs
const assert = require('node:assert/strict');
const M = require('../src/services/mikrotik-filter-backup');
const API = 'https://ejemplo.test'; const TOKEN = 'token-de-prueba-123';
const J = (o) => JSON.stringify(o);
const cuerpo = (rows, fin = rows.length) => ['v1', ...rows.map(J), `FIN ${fin}`].join('\n');
const FILAS = [
  { '.id': '*1', '.nextid': '*2', action: 'accept', bytes: '574', chain: 'input', comment: 'e1', 'connection-state': 'established,related,untracked', dynamic: 'false', invalid: 'false', packets: '2' },
  { '.id': '*2', '.nextid': '*A3', action: 'jump', chain: 'forward', comment: 'ROYOTA checkout filter v1', 'jump-target': 'royota-checkout-filter', dynamic: false, invalid: false },
  { '.id': '*A3', '.nextid': '*4', action: 'drop', chain: 'forward', comment: 'con "comillas", $var y \\ barra', hotspot: ['!auth'], 'dst-port': '53', protocol: 'udp', disabled: 'true', dynamic: 'false', about: 'aviso' },
  { '.id': '*4', '.nextid': '*FFFFFFFF', action: 'drop', chain: 'input', comment: 'HARDENING: Bloquear resto', disabled: false, dynamic: 'false' },
];
const lista = (filas = FILAS) => M.parseReport(cuerpo(filas));
const guardada = () => ({ rules_json: J(lista().rules), saved_at: '2026-12-24T18:00:00.000Z' });
const Q = { apiBase: API, token: TOKEN };
function armar(doc = null) {
  const db = { [M.DOC]: doc }; let t = 1_000_000; const logs = [];
  const b = M.createFilterBackup({ getDoc: async (p) => db[p] || null, setDoc: async (p, d, o) => { db[p] = o && o.merge ? { ...(db[p] || {}), ...d } : d; }, log: (m) => logs.push(m), now: () => t });
  return { b, db, logs, pasa: (ms) => { t += ms; }, pide: (o = {}) => b.nextRsc({ ...Q, ready: true, idle: true, ...o }) };
}
let n = 0; const ok = (m) => { n += 1; console.log('OK', m); };

(async () => {
  {
    const { rules: r, ids } = lista();
    assert.deepEqual(ids, ['*1', '*2', '*A3', '*4']);
    assert.deepEqual(r[0], { action: 'accept', chain: 'input', comment: 'e1', 'connection-state': 'established,related,untracked' });
    assert.deepEqual(r[2], { action: 'drop', chain: 'forward', comment: 'con "comillas", $var y \\ barra', disabled: 'yes', 'dst-port': '53', hotspot: '!auth', protocol: 'udp' });
    assert.equal(r[3].disabled, undefined);
    ok('la lista se guarda en orden, sin contadores ni datos propios del router');
  }
  {
    assert.throws(() => M.parseReport(cuerpo(FILAS, 5)), /incompleta/);
    assert.throws(() => M.parseReport(cuerpo(FILAS).replace(/\nFIN 4$/, '')), /incompleta/);
    assert.throws(() => M.parseReport('otra cosa'), /formato/);
    assert.throws(() => lista([{ ...FILAS[0], 'propiedad-nueva': 'x' }]), /desconocida/);
    assert.throws(() => lista([{ ...FILAS[0], dynamic: 'true' }]), /dinámica/);
    assert.throws(() => lista([{ ...FILAS[0], '.id': '*1 /system reboot' }]), /identificador/);
    assert.throws(() => lista([{ ...FILAS[0], chain: 'x; /system reboot' }]), /cadena/);
    assert.throws(() => lista([{ ...FILAS[0], comment: 'a\n/system reboot' }]), /no admitido/);
    assert.throws(() => lista(Array.from({ length: M.MAX_RULES + 1 }, () => FILAS[0])), /incompleta/);
    ok('una lista cortada, con datos raros o demasiado larga no se guarda');
  }
  {
    const c = lista().rules;
    const plan = (filas) => M.planRestore(c, lista(filas)).map((p) => [c.findIndex((x) => J(x) === J(p.rule)), p.before]);
    assert.deepEqual(plan(FILAS), []);
    assert.deepEqual(plan([]), [[0, null], [1, null], [2, null], [3, null]]);
    assert.deepEqual(plan([FILAS[0]]), [[1, null], [2, null], [3, null]], 'solo quedó la primera, como en el laboratorio');
    assert.deepEqual(plan([FILAS[1], FILAS[3]]), [[0, '*2'], [2, '*4']], 'cada una vuelve a su lugar');
    assert.deepEqual(plan([{ ...FILAS[0], '.id': '*99', comment: 'nueva' }, ...FILAS.slice(1)]), [[0, '*2']], 'una regla nueva no estorba');
    ok('se calcula qué falta y en qué lugar va');
  }
  {
    const s = M.buildRestore(M.planRestore(lista().rules, lista([FILAS[3]])), 1, API, TOKEN);
    const add = s.split('\n').filter((l) => /\/ip firewall filter add /.test(l));
    assert.equal(add.length, 3);
    assert.match(add[0], /add action="accept" chain="input" comment="e1" connection-state="established,related,untracked" place-before=\*4 \}/);
    assert.match(add[2], /comment="con \\"comillas\\", \\\$var y \\\\ barra" disabled="yes" dst-port="53" hotspot="!auth" protocol="udp"/);
    assert.match(s, /:if \(\$a = 1\) do=\{/);
    assert.doesNotMatch(s, /\b(remove|reboot|reset|set \[|disable|move)\b/);
    assert.throws(() => M.buildRestore([], 0, API, TOKEN), /nada/);
    assert.throws(() => M.buildRestore(M.planRestore(lista().rules, lista([])), 0, 'http://ejemplo.test', TOKEN), /URL/);
    assert.throws(() => M.buildReport(API, 'x"; /system reboot'), /Token/);
    ok('la reposición solo crea reglas, con el texto escapado, y solo si la lista del router no cambió');
  }
  {
    const s = M.buildReport(API, TOKEN);
    assert.doesNotMatch(s, /filter (add|remove|set|move|disable|enable)/);
    assert.match(s, /dynamic=no and !\(comment~"\^ROYOTA exento "\)/);
    ok('pedir la copia es solo lectura y no incluye las reglas de los equipos');
  }
  {
    const { b, db, pasa, pide } = armar();
    assert.equal(pide(), '', 'primero hay que saber si ya existe una copia');
    await b.load();
    assert.equal(pide({ idle: false }), ''); assert.equal(pide({ ready: false }), '');
    assert.match(pide(), /filter-report/);
    assert.equal(pide(), '');
    pasa(M.RETRY_MS + 1);
    assert.match(pide(), /filter-report/, 'si no llegó, se pide otra vez');
    await b.onReport(lista());
    assert.equal(db[M.DOC].count, 4);
    assert.equal(b.summary().filter_backup, 'copia al día: 4 reglas');
    pasa(M.RETRY_MS + 1);
    assert.equal(pide(), '', 'una vez al día');
    pasa(M.REFRESH_MS);
    assert.match(pide(), /filter-report/);
    ok('la copia se pide sola con el router tranquilo y se renueva cada día');
  }
  {
    const { b, db, pide } = armar(guardada()); await b.load();
    await b.onReport(lista(FILAS.slice(0, 3)));
    assert.equal(pide(), '', 'sin un arranque de por medio no se repone nada');
    assert.equal(db[M.DOC].rules_json, guardada().rules_json, 'la copia buena no se reemplaza');
    assert.equal(db[M.DOC_OTHER].count, 3);
    assert.equal(b.summary().filter_backup, 'faltan 1 reglas de la copia');
    await b.onReport(lista([...FILAS, { '.id': '*9', action: 'accept', chain: 'forward', comment: 'nueva' }]));
    assert.equal(db[M.DOC].count, 5, 'con reglas nuevas y todas las anteriores sí se actualiza');
    ok('una lista a la que le faltan reglas no reemplaza la copia ni repone lo que alguien quitó a mano');
  }
  {
    const { b, db, pasa, pide } = armar(guardada()); await b.load(); b.onReboot();
    assert.equal(b.busy(), true, 'la recarga de fichas espera');
    assert.equal(pide({ ready: false, idle: false }), '', 'primero la revisión del disco');
    assert.match(pide({ idle: false }), /filter-report/);
    await b.onReport(lista([FILAS[0]]));
    assert.equal(b.busy(), true);
    const r = pide({ idle: false }); assert.match(r, /reponer las reglas/); assert.match(r, /:if \(\$a = 1\) do=/); assert.equal((r.match(/filter add /g) || []).length, 3);
    assert.equal(pide({ idle: false }), '');
    pasa(M.RESEND_MS + 1);
    assert.match(pide({ idle: false }), /reponer las reglas/, 'si no llegó el resultado, se reenvía');
    b.onRestored(M.parseRestored({ a: '1', n: '4', e: '0' }));
    assert.match(pide({ idle: false }), /filter-report/, 'después se comprueba');
    await b.onReport(lista());
    assert.equal(b.busy(), false);
    assert.equal(b.summary().filter_backup, 'copia al día: 4 reglas'); assert.equal(b.summary().filter_restored, 3); assert.ok(b.summary().filter_restored_at);
    assert.equal(db[M.DOC_OTHER], undefined);
    ok('tras un apagón que borró las reglas, se reponen antes de la recarga y se comprueba que quedaron');
  }
  {
    const { b, pasa, pide } = armar(guardada()); await b.load(); b.onReboot(); b.release();
    assert.equal(b.busy(), false, 'si volvió la configuración vieja, la limpieza y la recarga siguen');
    assert.equal(pide({ ready: false, idle: false }), '');
    pasa(12 * 60_000);
    assert.match(pide({ idle: false }), /filter-report/, 'y al terminar la limpieza se compara');
    await b.onReport(lista()); assert.equal(b.summary().filter_backup, 'copia al día: 4 reglas');
    b.onReboot(); pasa(M.HOLD_MS + 1); assert.equal(b.busy(), false, 'nada espera más de 2 minutos');
    ok('con la configuración vieja de vuelta, primero se limpia y después se compara');
  }
  {
    const { b, pasa, pide } = armar(guardada()); await b.load(); b.onReboot();
    for (let i = 0; i < M.MAX_SENDS; i += 1) { assert.notEqual(pide({ idle: false }), ''); pasa(M.RESEND_MS + 1); }
    assert.equal(pide({ idle: false }), ''); assert.match(b.summary().filter_backup, /no envió la lista/);
    b.onReboot();
    for (let i = 0; i < M.MAX_ROUNDS; i += 1) { await b.onReport(lista([])); assert.match(pide({ idle: false }), /reponer/); b.onRestored({ a: 0, n: 0, e: 4 }); }
    await b.onReport(lista([])); assert.equal(b.busy(), false); assert.equal(b.summary().filter_backup, 'faltan 4 reglas de la copia');
    const x = armar(); await x.b.load(); x.b.onReboot(); assert.equal(x.b.busy(), false, 'sin copia no hay nada que esperar');
    await x.b.onReport(lista([])); assert.equal(x.db[M.DOC], null, 'una lista vacía no se guarda como copia');
    x.b.onInvalid('propiedad desconocida: rara'); assert.match(x.b.summary().filter_backup, /no válida: propiedad desconocida/);
    ok('con respuestas perdidas, errores o sin copia, el router sigue atendido');
  }
  {
    const { b, db, pide } = armar(guardada()); await b.load();
    await b.onCommands('/ip hotspot user add name=x\n:if ([:len [/ip firewall filter find where comment="x"]] = 1) do={}'); assert.equal(b.summary().filter_backup_rules, 4, 'consultar no la descarta');
    await b.onCommands('  /ip firewall filter\n  add chain=input action=drop comment="HARDENING: x"');
    assert.equal(b.summary().filter_backup_rules, 0); assert.equal(db[M.DOC].stale, true);
    const otro = M.createFilterBackup({ getDoc: async () => db[M.DOC], setDoc: async () => {} }); await otro.load(); assert.equal(otro.summary().filter_backup_rules, 0, 'tampoco sirve tras reiniciar el servidor');
    assert.match(pide(), /filter-report/); await b.onReport(lista()); assert.equal(db[M.DOC].stale, undefined); assert.equal(b.summary().filter_backup_rules, 4);
    ok('si el servidor cambia reglas, la copia se descarta y se toma otra');
  }
  {
    process.env.ENABLE_FILTER_BACKUP = 'false';
    const { b, pide } = armar(guardada()); await b.load(); b.onReboot();
    assert.equal(b.busy(), false); assert.equal(pide(), '');
    delete process.env.ENABLE_FILTER_BACKUP;
    ok('se puede apagar');
  }
  console.log(`\n${n} pruebas OK`);
})().catch((e) => { console.error('FALLO', e); process.exit(1); });
