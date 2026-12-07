/* ROYOTA — Exportar a Excel (.xlsx) el detalle de ventas del período seleccionado. Solo lectura, sin librerías
   externas: el archivo se arma en el navegador con las ventas que el panel ya tiene cargadas.
   No incluye teléfonos ni notas de clientes. */
(function (root) {
  'use strict';

  var history = typeof module === 'object' && module.exports ? require('./sales-history.js') : root.salesHistory;
  var METODOS = { efectivo: 'Efectivo', cash: 'Efectivo', activacion_portal: 'Activación en portal', whatsapp_bot: 'Bot WhatsApp', daviplata: 'DaviPlata', breb: 'Bre-B' };

  function medio(valor) {
    var pm = String(valor || '').trim().toLowerCase();
    if (!/^wompi(?:$|[_-])/.test(pm)) return Object.prototype.hasOwnProperty.call(METODOS, pm) ? METODOS[pm] : String(valor || '');
    if (pm.indexOf('sandbox') !== -1) return 'Wompi Pruebas';
    if (pm.indexOf('qr') !== -1) return 'Wompi QR';
    if (pm.indexOf('nequi') !== -1) return 'Wompi Nequi';
    if (pm.indexOf('pse') !== -1) return 'Wompi PSE';
    if (pm === 'wompi_card') return 'Wompi Tarjeta';
    if (pm === 'wompi_bancolombia_transfer') return 'Wompi Transferencia Bancolombia';
    return 'Wompi';
  }

  function fechaHora(s) {
    var c = s && s.created_at;
    if (c && typeof c.toDate === 'function') c = c.toDate();
    else if (typeof c === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:/.test(c)) c = c.replace(' ', 'T') + 'Z';
    var d = c ? new Date(c) : null;
    return d && !isNaN(d.getTime()) ? d : null;
  }

  /** Filas del detalle, de la más antigua a la más reciente. */
  function filas(ventas) {
    return (ventas || []).map(function (s) {
      var dia = history.diaDeVenta(s), d = fechaHora(s), hora = null;
      if (d) { // Colombia es UTC-5 todo el año
        var col = new Date(d.getTime() - 5 * 3600000);
        hora = (col.getUTCHours() * 3600 + col.getUTCMinutes() * 60 + col.getUTCSeconds()) / 86400;
      }
      return {
        orden: dia + ' ' + (hora === null ? '' : hora.toFixed(8)),
        dia: dia, hora: hora,
        ficha: String(s.voucher_code || s.voucher_id || ''),
        plan: String(s.plan_name || (s.plan_id ? 'Plan ' + s.plan_id : '')),
        valor: Number(s.amount) || 0,
        metodo: medio(s.payment_method),
        canal: history.CANALES[history.canalDeVenta(s)],
      };
    }).sort(function (a, b) { return a.orden < b.orden ? -1 : a.orden > b.orden ? 1 : 0; });
  }

  // ── XLSX mínimo ──
  function xml(t) {
    return String(t).replace(/[^\x09\x0A\x0D\x20-\uD7FF\uE000-\uFFFD]/g, '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  // Texto en línea: Excel nunca lo interpreta como fórmula.
  var texto = function (v, estilo) { return '<c t="inlineStr"' + (estilo ? ' s="' + estilo + '"' : '') + '><is><t xml:space="preserve">' + xml(v) + '</t></is></c>'; };
  var numero = function (v, estilo) { return v === null || v === '' ? '<c/>' : '<c s="' + (estilo || 0) + '"><v>' + v + '</v></c>'; };
  var serial = function (dia) { return dia ? (Date.parse(dia + 'T00:00:00Z') - Date.UTC(1899, 11, 30)) / 86400000 : null; };

  function hoja(lista, titulo) {
    var total = lista.reduce(function (n, f) { return n + f.valor; }, 0);
    var rows = [
      [texto('ROYOTA WiFi — Ventas', 1)],
      [texto(titulo)],
      [],
      [texto('Fecha', 1), texto('Hora', 1), texto('Ficha', 1), texto('Plan', 1), texto('Valor (COP)', 1), texto('Método de pago', 1), texto('Canal comercial', 1)],
    ];
    lista.forEach(function (f) {
      rows.push([numero(serial(f.dia), 2), numero(f.hora, 3), texto(f.ficha), texto(f.plan), numero(f.valor, 4), texto(f.metodo), texto(f.canal)]);
    });
    rows.push([]);
    rows.push([texto('Cantidad de ventas', 1), numero(lista.length, 1)]);
    rows.push([texto('Total de ingresos', 1), numero(total, 5)]);
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<cols><col min="1" max="1" width="20" customWidth="1"/><col min="2" max="2" width="12" customWidth="1"/><col min="3" max="3" width="18" customWidth="1"/>' +
      '<col min="4" max="4" width="24" customWidth="1"/><col min="5" max="5" width="14" customWidth="1"/><col min="6" max="6" width="32" customWidth="1"/><col min="7" max="7" width="20" customWidth="1"/></cols><sheetData>' +
      rows.map(function (c) { return '<row>' + c.join('') + '</row>'; }).join('') + '</sheetData></worksheet>';
  }

  var NS = 'http://schemas.openxmlformats.org/', DOC = NS + 'officeDocument/2006/relationships';
  var CAB = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  function partes(lista, titulo) {
    return [
      ['[Content_Types].xml', CAB + '<Types xmlns="' + NS + 'package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>'],
      ['_rels/.rels', CAB + '<Relationships xmlns="' + NS + 'package/2006/relationships"><Relationship Id="rId1" Type="' + DOC + '/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
      ['xl/workbook.xml', CAB + '<workbook xmlns="' + NS + 'spreadsheetml/2006/main" xmlns:r="' + DOC + '"><sheets><sheet name="Ventas" sheetId="1" r:id="rId1"/></sheets></workbook>'],
      ['xl/_rels/workbook.xml.rels', CAB + '<Relationships xmlns="' + NS + 'package/2006/relationships"><Relationship Id="rId1" Type="' + DOC + '/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="' + DOC + '/styles" Target="styles.xml"/></Relationships>'],
      ['xl/styles.xml', CAB + '<styleSheet xmlns="' + NS + 'spreadsheetml/2006/main"><numFmts count="2"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/><numFmt numFmtId="165" formatCode="hh:mm"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="6"><xf/><xf fontId="1" applyFont="1"/><xf numFmtId="164" applyNumberFormat="1"/><xf numFmtId="165" applyNumberFormat="1"/><xf numFmtId="3" applyNumberFormat="1"/><xf numFmtId="3" fontId="1" applyNumberFormat="1" applyFont="1"/></cellXfs></styleSheet>'],
      ['xl/worksheets/sheet1.xml', hoja(lista, titulo)],
    ];
  }

  var CRC = [];
  for (var n = 0; n < 256; n++) { var c = n; for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; CRC[n] = c >>> 0; }
  function crc32(b) { var c = 0xFFFFFFFF; for (var i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }

  /** ZIP sin compresión. */
  function zip(archivos) {
    var enc = new TextEncoder(), trozos = [], central = [], pos = 0;
    var le = function (v, n) { var a = []; for (var i = 0; i < n; i++) a.push((v >>> (8 * i)) & 255); return a; };
    var poner = function (destino, datos) { var u = datos instanceof Uint8Array ? datos : new Uint8Array(datos); destino.push(u); return u.length; };
    archivos.forEach(function (f) {
      var nombre = enc.encode(f[0]), datos = enc.encode(f[1]);
      var comun = [].concat(le(20, 2), le(0x0800, 2), le(0, 2), le(0, 2), le(0x21, 2), le(crc32(datos), 4), le(datos.length, 4), le(datos.length, 4), le(nombre.length, 2), le(0, 2));
      poner(central, [].concat(le(0x02014b50, 4), le(20, 2), comun, le(0, 2), le(0, 2), le(0, 2), le(0, 4), le(pos, 4)));
      poner(central, nombre);
      pos += poner(trozos, [].concat(le(0x04034b50, 4), comun));
      pos += poner(trozos, nombre);
      pos += poner(trozos, datos);
    });
    var tam = central.reduce(function (s, u) { return s + u.length; }, 0);
    var fin = new Uint8Array([].concat(le(0x06054b50, 4), le(0, 4), le(archivos.length, 2), le(archivos.length, 2), le(tam, 4), le(pos, 4), le(0, 2)));
    var todo = trozos.concat(central, [fin]);
    var out = new Uint8Array(todo.reduce(function (s, u) { return s + u.length; }, 0)), p = 0;
    todo.forEach(function (u) { out.set(u, p); p += u.length; });
    return out;
  }

  var xlsx = function (ventas, titulo) { return zip(partes(filas(ventas), titulo)); };
  var nombre = function (r, canal) {
    var periodo = !r.desde ? 'todo-el-historial' : r.desde === r.hasta ? r.desde : r.desde + '_a_' + r.hasta;
    var sufijo = Object.prototype.hasOwnProperty.call(history.CANALES, canal) ? '-' + canal.replace(/_/g, '-') : '';
    return 'ventas-royota-' + periodo + sufijo + '.xlsx';
  };

  var api = { filas: filas, xlsx: xlsx, nombre: nombre };
  if (typeof module === 'object' && module.exports) { module.exports = api; return; }
  root.salesExport = api;

  function iniciar() {
    var boton = document.getElementById('shExport');
    if (!boton) return;
    boton.addEventListener('click', function () {
      var sel = history.seleccion();
      if (!sel) return;
      var r = sel.rango;
      var titulo = 'Período: ' + (!r.desde ? 'todo el historial' : r.desde === r.hasta ? r.desde : r.desde + ' a ' + r.hasta) + ' (hora Colombia)';
      titulo += ' · Canal: ' + (history.CANALES[sel.canal] || 'Todos');
      var url = URL.createObjectURL(new Blob([xlsx(sel.ventas, titulo)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
      var a = document.createElement('a');
      a.href = url; a.download = nombre(r, sel.canal);
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', iniciar); else iniciar();
})(typeof window === 'object' ? window : this);
