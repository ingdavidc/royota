/* ROYOTA — Comparación mensual y estadísticas por plan y medio de pago. Solo lectura: usa las ventas que el panel
   ya tiene cargadas (sin lecturas adicionales a Firestore). Hora Colombia. */
(function (root) {
  'use strict';

  var nodo = typeof module === 'object' && module.exports;
  var history = nodo ? require('./sales-history.js') : root.salesHistory;
  var exportar = nodo ? require('./sales-export.js') : root.salesExport;
  var MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

  function mesSiguiente(m) {
    var a = Number(m.slice(0, 4)), n = Number(m.slice(5));
    return n === 12 ? (a + 1) + '-01' : a + '-' + String(n + 1).padStart(2, '0');
  }

  /** Un renglón por mes, desde la primera venta hasta el mes actual (incluye meses sin ventas), más reciente primero. */
  function porMes(ventas, mesActual) {
    var m = {};
    exportar.filas(ventas).forEach(function (f) {
      if (!f.dia) return;
      var k = f.dia.slice(0, 7);
      m[k] = m[k] || { cantidad: 0, total: 0 };
      m[k].cantidad++;
      m[k].total += f.valor;
    });
    var claves = Object.keys(m).sort();
    if (!claves.length) return [];
    var fin = claves[claves.length - 1] > mesActual ? claves[claves.length - 1] : mesActual;
    var out = [], previo = null;
    for (var k = claves[0]; k <= fin; k = mesSiguiente(k)) {
      var v = m[k] || { cantidad: 0, total: 0 };
      out.push({
        mes: k, cantidad: v.cantidad, total: v.total, enCurso: k === mesActual,
        diferencia: previo === null ? null : v.total - previo,
        variacion: previo ? Math.round((v.total - previo) / previo * 1000) / 10 : null,
      });
      previo = v.total;
    }
    return out.reverse();
  }

  /** Agrupa por 'plan' o 'metodo', de mayor a menor ingreso, con su participación en el total. */
  function agrupar(ventas, campo) {
    var g = {}, total = 0;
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

  var api = { porMes: porMes, agrupar: agrupar };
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
    var hoy = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(new Date());
    llenar('ssMesBody', todas ? porMes(todas.ventas, hoy.slice(0, 7)).map(function (r) {
      return [MESES[Number(r.mes.slice(5)) - 1] + ' ' + r.mes.slice(0, 4) + (r.enCurso ? ' (en curso)' : ''), r.cantidad, dinero(r.total), variacion(r)];
    }) : [], 4);
    [['ssPlanBody', 'plan'], ['ssMetodoBody', 'metodo']].forEach(function (p) {
      llenar(p[0], sel ? agrupar(sel.ventas, p[1]).map(function (r) { return [r.nombre, r.cantidad, dinero(r.total), pct(r.parte)]; }) : [], 4);
    });
  }

  document.addEventListener('royota:ventas', pintar);
  api.pintar = pintar;
})(typeof window === 'object' ? window : this);
