'use strict';
// Pruebas del reporte de memoria (solo lectura) y de las reglas de dispositivos autorizados.
const assert = require('node:assert/strict');
const h = require('../src/services/mikrotik-router-health');

const API = 'https://royota-bot.onrender.com';
const TOKEN = 'token-de-prueba-0123456789abcdefghij';
let n = 0;
const ok = (m) => { n++; console.log('OK', m); };

// 1. Reporte de memoria: solo lectura.
const rep = h.buildStorageReport(API, TOKEN);
const sinComentarios = rep.split('\n').filter((l) => !l.startsWith('#')).join('\n');
for (const prohibido of [/\badd\b/, /\bremove\b/, /\/system (reboot|reset|script|scheduler)/, /\/import/, /\bdisable\b/, /\benable\b/, /\bmove\b/]) {
  assert.doesNotMatch(sinComentarios, prohibido, `el reporte no debe contener ${prohibido}`);
}
assert.doesNotMatch(sinComentarios.replace(/:set /g, ''), /\bset\b/, 'solo :set de variables locales');
assert.match(rep, /\/tool fetch url=\("https:\/\/royota-bot\.onrender\.com\/api\/mikrotik\/sync\/storage\?f=/);
assert.match(rep, /check-certificate=yes output=none/);
assert.match(rep, /^:do \{/m);
assert.match(rep, /\} on-error=\{\}\n$/);
ok('el reporte de memoria es solo lectura, va por TLS verificado y no rompe el SYNC si falla');

assert.throws(() => h.buildStorageReport('http://x.com', TOKEN));
assert.throws(() => h.buildStorageReport(API + '/ruta', TOKEN));
assert.throws(() => h.buildStorageReport(API, 'con espacio y "comillas"'));
ok('rechaza URL sin https, con ruta o token con caracteres peligrosos');

// 2. Validación del reporte recibido.
const p = h.parseStorageReport({ f: '0', t: '16777216', ws: '123', nf: '30', sf: '9000', fr: '108', v1: '78', bh: '1', ex: '0', ib: '3', hu: '510', le: '12', lt: '2026-12-23 17:15:28', big: 'hotspot/login.html:25000,"x"<y>' });
assert.equal(p.free_hdd, 0);
assert.equal(p.total_hdd, 16777216);
assert.equal(p.filter_rules, 108);
assert.equal(p.v1_rules, 78);
assert.equal(p.save_errors_in_log, 12);
assert.equal(p.last_save_error, '20261223171528');
assert.equal(p.big_files, 'hotspot/login.html:25000,xy');
const q = h.parseStorageReport({ f: '-1', t: '100', fr: 'abc', le: '1e9' });
assert.equal(q.free_hdd, null);
assert.equal(q.filter_rules, null);
assert.equal(q.save_errors_in_log, null);
assert.throws(() => h.parseStorageReport({}));
ok('el servidor solo guarda números y texto saneado');

// 3. Reglas de dispositivos autorizados.
const ex = h.buildExemptRules(true);
assert.match(ex, /:if \(\[:len \[\/interface find where name="bridge-hotspot"\]\] != 1\) do=\{ :error/);
assert.match(ex, /:if \(\[:len \[\/interface list find where name="WAN"\]\] != 1\) do=\{ :error/);
assert.match(ex, /find where type="bypassed" and disabled=no/);
assert.match(ex, /\[:len \[find where comment=\$c\]\] = 0/, 'idempotente por comentario exacto');
assert.doesNotMatch(ex, /comment=\$c and disabled=no/, 'sin disabled=no en la comprobación (evita duplicar)');
assert.match(ex, /< 60\)\) do=\{/, 'tope de 60 reglas');
assert.match(ex, /add chain=forward action=accept in-interface=bridge-hotspot out-interface-list=WAN src-mac-address=\$mac comment=\$c place-before=\$first/);
assert.doesNotMatch(ex, /action=drop|out-interface=ether2|chain=input/, 'no toca otras reglas');
assert.match(ex, /:pick \[get \$r comment\] 14 31/, 'extrae la MAC del comentario');
assert.match(ex, /mac-address=\$mac and type="bypassed" and disabled=no\]\] = 0\) do=\{ remove \$r \}/, 'retira reglas sin binding');
ok('las reglas de exentos solo aceptan salida a WAN, son idempotentes, tienen tope y se limpian');

const off = h.buildExemptRules(false);
assert.equal(off.trim().split('\n').length, 2);
assert.match(off, /remove \[find where comment~"\^ROYOTA exento "\]/);
ok('ENABLE_EXEMPT_FIREWALL=false retira todas las reglas de exentos');

// 4. Frecuencias.
h._reset();
const t0 = 1_000_000_000_000;
assert.equal(h.storageReportDue(t0), true);
assert.equal(h.storageReportDue(t0 + 5_000), false);
assert.equal(h.storageReportDue(t0 + 15 * 60_000), true);
assert.equal(h.exemptDue(false, t0), true);
assert.equal(h.exemptDue(false, t0 + 60_000), false);
assert.equal(h.exemptDue(true, t0 + 61_000), true, 'tras entregar bindings se fuerza');
assert.equal(h.exemptDue(false, t0 + 10 * 60_000 + 61_000), true);
ok('reporte cada 15 min (el primero al arrancar) y exentos cada 10 min o tras entregar bindings');

// 5. Lista de dispositivos autorizados: solo lectura y validada al recibirla.
const br = h.buildBindingsReport(API, TOKEN);
const brCode = br.split('\n').filter((l) => !l.startsWith('#')).join('\n');
for (const prohibido of [/\badd\b/, /\bremove\b/, /\/system (reboot|reset|script|scheduler)/, /\/import/, /\bdisable\b/, /\benable\b/, /\bmove\b/]) {
  assert.doesNotMatch(brCode, prohibido, `la lista no debe contener ${prohibido}`);
}
assert.doesNotMatch(brCode.replace(/:set /g, ''), /\bset\b/, 'solo :set de variables locales');
assert.match(br, /\/tool fetch url="https:\/\/royota-bot\.onrender\.com\/api\/mikrotik\/sync\/bindings-report" http-method=post/);
assert.match(br, /check-certificate=yes output=none/);
assert.match(br, /\[:len \$d\] < 12000/, 'tope de tamaño');
assert.throws(() => h.buildBindingsReport('http://x.com', TOKEN));
assert.throws(() => h.buildBindingsReport(API, 'tok"en; /system reboot'));
const items = h.parseBindingsReport([
  'v1',
  '70:85:6c:ef:7b:32||bypassed|false|AP Ruijie nuevo',
  'AA:BB:CC:DD:EE:01|192.168.20.248|bypassed|true|TV <b>Restaurante</b>|x',
  '|192.168.20.9|regular|false|solo IP',
  'malo|1.2.3.4|bypassed|false|x',
  'AA:BB:CC:DD:EE:02|999.1|bypassed|false|x',
  'AA:BB:CC:DD:EE:03||raro|false|x',
  '||bypassed|false|vacio',
  'AA:BB:CC:DD:EE:04||bypassed',
].join('\n'));
assert.equal(items.length, 3);
assert.deepEqual(items[0], { mac: '70:85:6C:EF:7B:32', address: '', type: 'bypassed', disabled: false, comment: 'AP Ruijie nuevo' });
assert.equal(items[1].disabled, true);
assert.equal(items[1].comment, 'TV bRestaurante/b|x', 'sin < > y conserva el resto');
assert.equal(items[2].mac, '');
assert.throws(() => h.parseBindingsReport('hola\nAA:BB:CC:DD:EE:01||bypassed|false|x'));
const muchos = ['v1'];
for (let i = 0; i < 250; i++) muchos.push(`AA:BB:CC:DD:${String((i >> 8) & 255).padStart(2, '0')}:${(i & 255).toString(16).padStart(2, '0').toUpperCase()}||bypassed|false|d${i}`);
assert.equal(h.parseBindingsReport(muchos.join('\n')).length, 200, 'máximo 200');
ok('la lista de dispositivos es solo lectura, usa TLS verificado y se valida al recibirla');

// 6. Una entrega de bindings repetida (p. ej. sin ACK) no dispara scripts en cada SYNC.
h._reset();
const t1 = 2_000_000_000_000;
assert.equal(h.exemptDue(false, t1), true);
assert.equal(h.exemptDue(true, t1 + 5_000), false, 'forzado dentro de 30 s: queda pendiente');
assert.equal(h.exemptDue(false, t1 + 20_000), false);
assert.equal(h.exemptDue(false, t1 + 30_000), true, 'el pendiente sale a los 30 s sin otro forzado');
assert.equal(h.exemptDue(false, t1 + 40_000), false, 'sin pendiente vuelve a cada 10 min');
assert.equal(h.bindingsReportDue(false, true, t1), true, 'va con el reporte de memoria');
assert.equal(h.bindingsReportDue(true, false, t1 + 15_000), false, 'tras bindings: máximo 1 por minuto');
assert.equal(h.bindingsReportDue(false, false, t1 + 45_000), false);
assert.equal(h.bindingsReportDue(false, false, t1 + 60_000), true, 'el pendiente sale al minuto');
assert.equal(h.bindingsReportDue(false, false, t1 + 200_000), false, 'sin cambios no se repite');
let envios = 0;
for (let s = 0; s < 3600; s += 5) if (h.bindingsReportDue(true, false, t1 + 300_000 + s * 1000)) envios++;
assert.ok(envios <= 61, `una entrega repetida cada 5 s durante 1 h genera como máximo 61 listas (hubo ${envios})`);
ok('una entrega repetida no dispara la lista ni los exentos en cada SYNC');

// 7. Línea de binding exacta: no toca otras entradas de la misma MAC y confirma solo la entrada exacta.
const { buildBindingUpsert } = require('../src/services/mikrotik-binding-line');
const conIp = buildBindingUpsert({ mac: '70:85:6C:EF:7B:32', type: 'bypassed', address: '192.168.20.10', comment: 'AP RIO', ackVar: 'royAckQ', ackId: 'BIND_70856CEF7B32' });
assert.match(conIp, /find where mac-address="70:85:6C:EF:7B:32" and address="192\.168\.20\.10"\]/);
assert.match(conIp, /set \$royBf type=bypassed comment="AP RIO"/);
assert.doesNotMatch(conIp, /set \[find mac-address=/, 'ya no cambia todas las entradas de la MAC');
assert.doesNotMatch(conIp, /remove/);
assert.match(conIp, /:if \(\[:len \[\/ip hotspot ip-binding find where mac-address="70:85:6C:EF:7B:32" and address="192\.168\.20\.10"\]\] > 0\) do=\{ :set royAckQ \(\$royAckQ \. "BIND_70856CEF7B32,"\) \}/);
const sinIp = buildBindingUpsert({ mac: '70:85:6C:EF:7B:32', type: 'blocked', address: '', comment: 'AP RIO', ackVar: 'royAckB', ackId: '17' });
assert.match(sinIp, /find where mac-address="70:85:6C:EF:7B:32" and !address\]/);
assert.match(sinIp, /add mac-address="70:85:6C:EF:7B:32" type=blocked comment="AP RIO" server=all/);
assert.doesNotMatch(sinIp, / address="/, "sin cláusula de IP");
for (const malo of [
  { mac: '70:85:6c:ef:7b:32' }, { type: 'otro' }, { address: '1.2.3' }, { ackVar: 'x' }, { ackId: 'a b' }, { comment: 'x"; /system reboot' },
]) assert.throws(() => buildBindingUpsert({ mac: '70:85:6C:EF:7B:32', type: 'bypassed', address: '', comment: 'ok', ackVar: 'royAckQ', ackId: 'A1', ...malo }));
const sinAck = buildBindingUpsert({ mac: '70:85:6C:EF:7B:32', type: 'bypassed', address: '', comment: 'AP RIO', ackVar: null });
assert.doesNotMatch(sinAck, /royAck/, 'sin variable de ACK no confirma nada');
assert.match(sinAck, /\} on-error=\{\}$/);
ok('la línea de binding apunta a la entrada exacta y rechaza datos sin validar');

// 8. Estado de conexión: solo lectura, TLS verificado y validado al recibirlo.
const dr = h.buildDevicesReport(API, TOKEN);
const drCode = dr.split('\n').filter((l) => !l.startsWith('#')).join('\n');
for (const prohibido of [/\badd\b/, /\bremove\b/, /\/system (reboot|reset|script|scheduler)/, /\/import/, /\bdisable\b/, /\benable\b/, /\bmove\b/]) {
  assert.doesNotMatch(drCode, prohibido, `el estado no debe contener ${prohibido}`);
}
assert.doesNotMatch(drCode.replace(/:set /g, ''), /\bset\b/, 'solo :set de variables locales');
assert.match(dr, /\/tool fetch url="https:\/\/royota-bot\.onrender\.com\/api\/mikrotik\/sync\/devices-report" http-method=post/);
assert.match(dr, /check-certificate=yes output=none/);
assert.match(dr, /\[:len \$d\] < 9000/, 'tope de tamaño');
assert.match(dr, /:if \(\$n < 20\)/, 'máximo 20 equipos parecidos');
assert.match(dr, /host-name\] re="\[A-Za-z0-9\._-\]"\]/, 'el nombre que pone el equipo se sanea en el router');
assert.throws(() => h.buildDevicesReport('http://x.com', TOKEN));
const dv = h.parseDevicesReport([
  'v1',
  'B|70:85:6c:ef:7b:32|192.168.20.57|bridge-hotspot|192.168.20.57|bound|Ruijie-AP|192.168.20.57|false|false',
  'B|70:85:6C:EF:7B:32|1.1.1.1|x|||||true|true',
  'B|66:6F:87:FF:D1:94||||waiting||192.168.20.248|true|false',
  'B|AA:BB:CC:DD:EE:01|999.1.1.1|br<script>|10.0.0.1|BOUND!|a b|x|true|false',
  'B|malo|1.1.1.1|x|||||true|true',
  'B|AA:BB:CC:DD:EE:02|1.1.1.1',
  'N|70:85:6C:EF:7B:33|192.168.20.58|bridge-hotspot|RAP2266',
  'X|AA:BB:CC:DD:EE:03|1.1.1.1|x|y',
].join('\n'));
assert.equal(dv.items.length, 3, 'una fila por MAC y sin líneas inválidas');
assert.deepEqual(dv.items[0], { mac: '70:85:6C:EF:7B:32', arp_ip: '192.168.20.57', arp_iface: 'bridge-hotspot', lease_ip: '192.168.20.57', lease_status: 'bound', host_name: 'Ruijie-AP', host_ip: '192.168.20.57', bypassed: false, authorized: false });
assert.equal(dv.items[1].bypassed, true);
assert.deepEqual([dv.items[2].arp_ip, dv.items[2].arp_iface, dv.items[2].lease_status, dv.items[2].host_name, dv.items[2].host_ip], ['', '', '', '', ''], 'campos inválidos quedan vacíos');
assert.deepEqual(dv.near, [{ mac: '70:85:6C:EF:7B:33', arp_ip: '192.168.20.58', arp_iface: 'bridge-hotspot', host_name: 'RAP2266' }]);
assert.throws(() => h.parseDevicesReport('hola'));
ok('el estado de conexión es solo lectura, usa TLS verificado y se valida al recibirlo');

console.log(`\n${n} grupos de pruebas OK`);
