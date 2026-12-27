/* ROYOTA — Comparación mensual y estadísticas por plan y medio de pago. Solo lectura: usa las ventas que el panel
   ya tiene cargadas (sin lecturas adicionales a Firestore). Hora Colombia. */
(function (root) {
  'use strict';

  var nodo = typeof module === 'object' && module.exports;
  var history = nodo ? require('./sales-history.js') : root.salesHistory;
  var exportar = nodo ? require('./sales-export.js') : root.salesExport;
  var MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

  function moverMes(mes, paso) {
    var fecha = new Date(mes + '-01T12:00:00Z');
    fecha.setUTCMonth(fecha.getUTCMonth() + paso);
    return fecha.toISOString().slice(0, 7);
  }

  /** El rango limita los meses visibles. Con fechaCorte el mes en curso se compara al mismo día del anterior. */
  function porMes(ventas, mesActual, rango, fechaCorte) {
    var m = {};
    var mesAnterior = fechaCorte ? moverMes(mesActual, -1) : '';
    var anteriorAlCorte = 0;
    exportar.filas(ventas).forEach(function (f) {
      if (!f.dia) return;
      var k = f.dia.slice(0, 7);
      if (fechaCorte && k === mesActual && f.dia > fechaCorte) return;
      if (k === mesAnterior && f.dia.slice(8) <= fechaCorte.slice(8)) anteriorAlCorte += f.valor;
      m[k] = m[k] || { cantidad: 0, total: 0 };
      m[k].cantidad++;
      m[k].total += f.valor;
    });
    var claves = Object.keys(m).sort();
    if (!claves.length) return [];
    var fin = claves[claves.length - 1] > mesActual ? claves[claves.length - 1] : mesActual;
    var desde = rango && rango.desde.slice(0, 7), hasta = rango && rango.hasta.slice(0, 7);
    var out = [], previo = null;
    for (var k = claves[0]; k <= fin && (!hasta || k <= hasta); k = moverMes(k, 1)) {
      var v = m[k] || { cantidad: 0, total: 0 };
      var base = fechaCorte && k === mesActual && previo !== null ? anteriorAlCorte : previo;
      if (!desde || k >= desde) out.push({
        mes: k, cantidad: v.cantidad, total: v.total, enCurso: k === mesActual,
        diferencia: base === null ? null : v.total - base,
        variacion: base ? Math.round((v.total - base) / base * 1000) / 10 : null,
      });
      previo = v.total;
    }
    return out.reverse();
  }

  /** Agrupa por 'plan' o 'metodo', de mayor a menor ingreso, con su participación en el total. */
  function agrupar(ventas, campo) {
    var g = Object.create(null), total = 0;
    exportar.filas(ventas).forEach(function (f) {
      var k = f[campo] || 'Sin dato';
      g[k] = g[k] || { nombre: k, cantidad: 0, total: 0 };
      g[k].cantidad++;
      g[k].total += f.valor;
      total += f.valor;
    });
    return Object.keys(g).map(function (k) {
      g[k].parte = total ? Math.round(g[k].total / total * 1000) / 10 : 0;
      return g[k];
    }).sort(function (a, b) { return b.total - a.total || b.cantidad - a.cantidad; });
  }

  function porCanal(ventas, canal) {
    var totales = {}, canales = Object.keys(history.CANALES);
    canales.forEach(function (id) { totales[id] = { nombre: history.CANALES[id], cantidad: 0, total: 0 }; });
    (ventas || []).forEach(function (s) {
      var grupo = totales[history.canalDeVenta(s)];
      grupo.cantidad++;
      grupo.total += Number(s.amount) || 0;
    });
    return (Object.prototype.hasOwnProperty.call(totales, canal) ? [canal] : canales.filter(function (id) { return id !== 'pruebas' || totales[id].cantidad; })).map(function (id) { return totales[id]; });
  }

  var api = { porMes: porMes, agrupar: agrupar, porCanal: porCanal };
  if (nodo) { module.exports = api; return; }
  root.salesStats = api;

  // ── Interfaz ──
  var $ = function (id) { return document.getElementById(id); };
  var dinero = function (n) { return '$' + Number(n || 0).toLocaleString('es-CO'); };
  var pct = function (n) { return n.toLocaleString('es-CO') + '%'; };

  function llenar(id, filas, columnas) {
    var tb = $(id);
    if (!tb) return;
    tb.textContent = '';
    if (!filas.length) {
      var vacia = tb.insertRow().insertCell();
      vacia.colSpan = columnas;
      vacia.textContent = 'Sin ventas';
      vacia.style.cssText = 'color:var(--muted);text-align:center';
      return;
    }
    filas.forEach(function (celdas) {
      var tr = tb.insertRow();
      celdas.forEach(function (c) {
        var td = tr.insertCell();
        td.textContent = c && c.t !== undefined ? c.t : c;
        if (c && c.color) td.style.color = c.color;
      });
    });
  }

  function variacion(r) {
    if (r.diferencia === null) return '—';
    var signo = r.diferencia > 0 ? '▲ +' : r.diferencia < 0 ? '▼ −' : '= ';
    return {
      t: signo + dinero(Math.abs(r.diferencia)) + (r.variacion === null ? '' : ' (' + pct(Math.abs(r.variacion)) + ')'),
      // El mes en curso está incompleto: no se colorea como subida o bajada.
      color: r.enCurso ? 'var(--muted)' : r.diferencia > 0 ? 'var(--green)' : r.diferencia < 0 ? 'var(--red)' : '',
    };
  }

  function pintar() {
    var todas = history.seleccion('todas'), sel = history.seleccion();
    var hoy = history.diaBogota(new Date());
    llenar('ssCanalBody', sel ? porCanal(sel.ventas, sel.canal).map(function (r) {
      return [r.nombre, r.cantidad, dinero(r.total)];
    }) : [], 3);
    llenar('ssMesBody', todas && sel ? porMes(todas.ventas, hoy.slice(0, 7), sel.rango, hoy).map(function (r) {
      return [MESES[Number(r.mes.slice(5)) - 1] + ' ' + r.mes.slice(0, 4) + (r.enCurso ? ' (en curso)' : ''), r.cantidad, dinero(r.total), variacion(r)];
    }) : [], 4);
    [['ssPlanBody', 'plan'], ['ssMetodoBody', 'metodo']].forEach(function (p) {
      llenar(p[0], sel ? agrupar(sel.ventas, p[1]).map(function (r) { return [r.nombre, r.cantidad, dinero(r.total), pct(r.parte)]; }) : [], 4);
    });
  }

  document.addEventListener('royota:ventas', pintar);
  api.pintar = pintar;
})(typeof window === 'object' ? window : this);
