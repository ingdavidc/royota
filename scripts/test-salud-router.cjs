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
assert.match(dr, /s=\[:tostr \[\/ip dhcp-server lease get \$x host-name\]\] re="\[A-Za-z0-9\._-\]"\]/, 'el nombre que pone el equipo se sanea en el router');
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

// 9. Estado v2: presencia real y datos del DHCP.
const d2 = h.parseDevicesReport([
  'v2',
  'B|70:85:6C:EF:7B:32|192.168.23.250|bridge-hotspot|192.168.23.250|bound|RAP62-OD|192.168.23.250|true|false|reachable|true|57s|00:00:01|1|31',
  'B|50:F4:EB:69:61:86|192.168.20.8|bridge-hotspot|192.168.20.8|bound||||false|stale|false|5h3m2s||1|900',
  'B|AA:BB:CC:DD:EE:04|1.1.1.1|x|||||true|true',
  'D|dhcp-hotspot|bridge-hotspot|01:00:00|192.168.20.10-192.168.23.250|false',
  'D|malo;|x|1h|$(rm)|false',
  'H|hotspot1|bridge-hotspot|pool-hotspot|1|5m|none',
  'K|74:08:AA:0A:68:5A|192.168.20.2|waiting|false',
  'K|74:08:AA:0A:68:5A|192.168.20.3|waiting|false',
].join('\n'));
assert.equal(d2.items.length, 2, 'en v2 se exige el ancho completo');
assert.deepEqual([d2.items[0].arp_status, d2.items[0].lease_dynamic, d2.items[0].lease_seen, d2.items[0].host_idle, d2.items[0].exempt_rule, d2.items[0].exempt_packets], ['reachable', true, '57s', '00:00:01', 1, 31]);
assert.deepEqual(d2.net.dhcp[0], { name: 'dhcp-hotspot', iface: 'bridge-hotspot', lease_time: '01:00:00', ranges: '192.168.20.10-192.168.23.250', disabled: false });
assert.deepEqual([d2.net.dhcp[1].name, d2.net.dhcp[1].ranges], ['', ''], 'texto inesperado queda vacío');
assert.deepEqual(d2.net.hotspot[0], { name: 'hotspot1', iface: 'bridge-hotspot', pool: 'pool-hotspot', per_mac: '1', idle: '5m', keepalive: 'none' });
assert.deepEqual(d2.net.static_leases, [{ mac: '74:08:AA:0A:68:5A', ip: '192.168.20.2', status: 'waiting', disabled: false }]);
ok('el estado v2 trae presencia real y la configuración del DHCP, validados');

// 10. El panel no llama conectado a un equipo que solo dejó rastro en el ARP o en el DHCP.
const adminJs = require('fs').readFileSync(require('path').join(__dirname, '../public/js/admin.js'), 'utf8').replace(/\r\n/g, '\n');
const corte = (name) => { const i = adminJs.indexOf(`function ${name}(`); return adminJs.slice(i, adminJs.indexOf('\n}\n', i) + 3); };
const { estado, dura } = new Function(`${corte('connectionStatusFor')}\n${corte('routerDurationText')}\nreturn { estado: connectionStatusFor, dura: routerDurationText };`)();
const [apRio, cel] = d2.items;
assert.equal(estado({ address: '192.168.20.8', type: 'bypassed' }, cel).text, '⚪ No está conectado ahora · última señal hace 5 horas');
assert.equal(estado({ address: '', type: 'bypassed' }, apRio).text, '🟢 Conectado (IP 192.168.23.250) · navega sin PIN');
assert.equal(estado({ address: '192.168.20.3', type: 'bypassed' }, apRio).text, '🟢 Conectado (IP 192.168.23.250) · navega sin PIN', 'exento por MAC aunque este registro pida otra IP');
assert.match(estado({ address: '192.168.20.4', type: 'bypassed' }, { host_ip: '192.168.23.240', bypassed: false, authorized: false }).text, /pero este registro pide la 192\.168\.20\.4: el router le pide ficha/);
assert.match(estado({ address: '', type: 'bypassed' }, { arp_ip: '1.1.1.1', arp_status: 'stale', lease_status: 'bound', lease_ip: '1.1.1.1' }).text, /^⚪ No está conectado ahora$/);
assert.match(estado({ address: '', type: 'blocked' }, apRio).text, /bloqueado$/);
assert.equal(estado({ address: '' }, undefined), null);
assert.deepEqual(['40s', '1m5s', '02:00:00', '1d3h', '2w1d', 'never', ''].map(dura), ['menos de 1 minuto', '1 minuto', '2 horas', '1 día', '15 días', '', '']);
ok('el panel solo dice conectado con presencia real y muestra la última señal');

// 11. Detalle del disco: solo lectura, TLS verificado y validado al recibirlo.
const dk = h.buildDiskReport(API, TOKEN);
const dkCode = dk.split('\n').filter((l) => !l.startsWith('#')).join('\n');
for (const prohibido of [/\badd\b/, /\bremove\b/, /\/system (reboot|reset)/, /\/import/, /\bdisable\b/, /\benable\b/, /\buninstall\b/, /\bapply-changes\b/, /contents/, /get \$i source/]) {
  assert.doesNotMatch(dkCode, prohibido, `el detalle del disco no debe contener ${prohibido}`);
}
assert.doesNotMatch(dkCode.replace(/:set /g, ''), /\bset\b/, 'solo :set de variables locales');
assert.match(dk, /disk-report" http-method=post .*check-certificate=yes output=none/);
const dp = h.parseDiskReport(['v1', 'F|flash/x.backup|24825|.backup file|2026-11-01 10:00:00', 'F|mal<script>|x|a|b', 'P|routeros|7.25.1|12000000|false', 'X|certificados|2', 'X|MALO|2', 'L|2026-12-23 21:22:49|could not save <b>x</b>'].join('\n'));
assert.deepEqual(dp.files[0], { name: 'flash/x.backup', size: 24825, type: '.backup file', time: '2026-11-01 10:00:00' });
assert.equal(dp.files[1].name, 'malscript');
assert.deepEqual(dp.packages, [{ name: 'routeros', version: '7.25.1', size: '12000000', disabled: false }]);
assert.deepEqual(dp.info, { certificados: '2' });
assert.doesNotMatch(dp.log[0].message, /[<>]/);
assert.throws(() => h.parseDiskReport('v1\n'));
assert.throws(() => h.parseDiskReport('hola'));
h._reset();
assert.equal(h.diskReportDue(10 * 3600_000), true);
assert.equal(h.diskReportDue(15 * 3600_000), false, 'como máximo cada 6 h');
assert.equal(h.diskReportDue(16 * 3600_000), true);
ok('el detalle del disco es solo lectura y se valida al recibirlo');

// 12. Rango de equipos: exención por MAC, IP reservada y rango de clientes.
const eq = require('../src/services/mikrotik-equipment-range');
const er = eq.buildEquipmentRules(true);
const erCode = er.split('\n').filter((l) => !l.startsWith('#')).join('\n');
for (const prohibido of [/\/system/, /\/import/, /\/tool/, /\/ip firewall/, /\/ip route/, /\/interface/, /\/user/, /\bdisable\b/, /\benable\b/, /make-static/]) {
  assert.doesNotMatch(erCode, prohibido, `el rango de equipos no debe contener ${prohibido}`);
}
const escrituras = erCode.match(/\/ip [a-z-]+(?: [a-z-]+)? (?:add|set|unset|remove) /g).sort();
assert.deepEqual(escrituras, [
  '/ip dhcp-server lease add ', '/ip dhcp-server lease add ', '/ip dhcp-server lease remove ', '/ip dhcp-server lease remove ', '/ip dhcp-server lease remove ',
  '/ip dhcp-server lease set ', '/ip dhcp-server lease set ',
  '/ip hotspot ip-binding add ', '/ip hotspot ip-binding remove ', '/ip pool set ',
], 'solo escribe reservas, registros por MAC y el rango de clientes');
assert.match(er, /ip-binding remove \$b \}/);
assert.match(er, /find where comment~"\^ROYOTA MAC "\] do=\{/, 'solo borra sus propios registros gemelos');
assert.match(er, /lease find where dynamic=no and comment~"\^ROYOTA equipo "\] do=\{/, 'solo borra sus propias reservas');
assert.match(er, /:local sl \[\/ip dhcp-server lease find where mac-address=\$m and dynamic=no\]\n\s+:if \(\[:len \$sl\] = 0\) do=\{/, 'solo crea una reserva si la MAC no tiene ninguna');
assert.match(er, /\[:len \$sl\] = 1\) && \(\[:tostr \[\/ip dhcp-server lease get \[:pick \$sl 0\] comment\]\] ~ "\^ROYOTA equipo "\)/, 'solo ajusta sus propias reservas');
assert.ok(er.indexOf('lease add mac-address=$m') < er.indexOf('lease remove $main'), 'crea la reserva antes de quitar el préstamo dinámico');
assert.match(er, /address=\$ip client-id=\$cid server=\$sn/, 'la reserva se ata al identificador del equipo');
assert.match(er, /\$c ~ "\^\[0-9\.\]\+\\\$"/, 'el fin de línea va escapado para RouterOS');
assert.match(er, /:for i from=2 to=20 do=/);
assert.match(er, /\$x <= 192\.168\.20\.20\).*:set x 192\.168\.20\.21; :set ch true/);
assert.match(er, /address~"\^192\.168\.20\.1\/"/, 'exige que la red sea la esperada');
const eOff = eq.buildEquipmentRules(false);
assert.doesNotMatch(eOff, /\badd\b|\bset\b/);
assert.equal((eOff.match(/remove \[find where [^\]]*comment~"\^ROYOTA (MAC|equipo) "\]/g) || []).length, 2);
const flagPrev = process.env.ENABLE_EQUIPMENT_RANGE;
process.env.ENABLE_EQUIPMENT_RANGE = 'false'; assert.equal(eq.buildEquipmentRules(), eOff);
delete process.env.ENABLE_EQUIPMENT_RANGE; assert.equal(eq.buildEquipmentRules(), er);
if (flagPrev !== undefined) process.env.ENABLE_EQUIPMENT_RANGE = flagPrev;
ok('el rango de equipos solo escribe bindings, reservas y el inicio del rango de clientes, y solo borra lo propio');

// 13. El panel muestra una fila por equipo y su IP reservada.
const { gemelo, reservada } = new Function(`${corte('isMacTwin')}\n${corte('reservedIpFor')}\nreturn { gemelo: isMacTwin, reservada: reservedIpFor };`)();
const lista = [
  { mac: 'AA:BB:CC:DD:EE:04', address: '192.168.20.4', comment: 'Tablet' },
  { mac: 'aa:bb:cc:dd:ee:04', address: '', comment: 'ROYOTA MAC Tablet' },
  { mac: '70:85:6C:EF:7B:32', address: '', comment: 'AP RIO' },
  { mac: 'AA:BB:CC:DD:EE:05', address: '', comment: 'ROYOTA MAC suelto' },
];
assert.deepEqual(lista.map((r) => gemelo(r, lista)), [false, true, false, false]);
assert.equal(reservada({ lease_ip: '192.168.20.5', lease_dynamic: false }), '192.168.20.5');
assert.equal(reservada({ lease_ip: '192.168.23.242', lease_dynamic: true }), '');
assert.equal(reservada({ lease_ip: '192.168.23.242' }), '', 'un reporte viejo no dice si es reserva');
assert.equal(reservada(undefined), '');
ok('el panel junta el registro por MAC con su equipo y muestra la IP reservada');

console.log(`\n${n} grupos de pruebas OK`);
