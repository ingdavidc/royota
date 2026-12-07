/* ROYOTA — Historial de ventas por período (solo lectura).
   Usa la misma lista que ya descarga el tablero (onSalesChange): no hace consultas adicionales a Firestore.
   Todas las fechas son días calendario de Colombia (America/Bogota). */
(function (root) {
  'use strict';

  var MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

  var CANALES = Object.freeze({ presencial: 'Presencial', en_linea: 'En línea', sin_clasificar: 'Sin clasificar' });
  var FORMATO_DIA = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' });

  function diaBogota(d) { return FORMATO_DIA.format(d); }

  function diaValido(valor) {
    if (typeof valor !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(valor)) return false;
    var fecha = new Date(valor + 'T00:00:00Z');
    return !isNaN(fecha.getTime()) && fecha.toISOString().slice(0, 10) === valor;
  }

  // Una activación o un medio de pago ambiguo no indican dónde se compró la ficha.
  function canalDeVenta(s) {
    if (!s) return 'sin_clasificar';
    var metodo = String(s.payment_method || '').trim().toLowerCase();
    var vendedor = String(s.seller_id || '').trim() !== '';
    var enLinea = /^wompi(?:_[a-z0-9_]+)?$/.test(metodo) || metodo === 'whatsapp_bot';
    if (metodo === 'activacion_portal' || /^wompi.*(?:sandbox|prueba|test)/.test(metodo) || (vendedor && enLinea)) return 'sin_clasificar';
    if (enLinea) return 'en_linea';
    if (vendedor || metodo === 'efectivo' || metodo === 'cash') return 'presencial';
    return 'sin_clasificar';
  }

  function coincideCanal(s, canal) {
    return !canal || canal === 'todos' || canalDeVenta(s) === canal;
  }

  // Mismo criterio que las tarjetas del tablero: campo `date`; si falta, `created_at` llevado a hora Colombia.
  function diaDeVenta(s) {
    if (s && diaValido(s.date)) return s.date;
    var c = s && s.created_at;
    if (!c) return '';
    if (typeof c.toDate === 'function') c = c.toDate();
    else if (typeof c === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:/.test(c)) c = c.replace(' ', 'T') + 'Z';
    var d = new Date(c);
    return isNaN(d.getTime()) ? '' : diaBogota(d);
  }

  // Aritmética sobre días 'AAAA-MM-DD' en UTC: no depende de la zona del equipo.
  function sumarDias(dia, n) {
    var d = new Date(dia + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }
  function rangoMes(anio, mes) { // mes 1..12
    var ultimo = new Date(Date.UTC(anio, mes, 0)).getUTCDate();
    var p = anio + '-' + String(mes).padStart(2, '0') + '-';
    return { desde: p + '01', hasta: p + String(ultimo).padStart(2, '0') };
  }

  /** Devuelve {desde, hasta} inclusivos; '' = sin límite. null si faltan datos o el rango es inválido. */
  function rango(periodo, opts, ahora) {
    var hoy = diaBogota(ahora || new Date());
    var anio = Number(hoy.slice(0, 4)), mes = Number(hoy.slice(5, 7));
    opts = opts || {};
    if (periodo === 'hoy') return { desde: hoy, hasta: hoy };
    if (periodo === 'ayer') { var a = sumarDias(hoy, -1); return { desde: a, hasta: a }; }
    if (periodo === 'semana') { // lunes a hoy
      var dow = new Date(hoy + 'T12:00:00Z').getUTCDay();
      return { desde: sumarDias(hoy, -((dow + 6) % 7)), hasta: hoy };
    }
    if (periodo === 'mes') return rangoMes(anio, mes);
    if (periodo === 'mes_anterior') return mes === 1 ? rangoMes(anio - 1, 12) : rangoMes(anio, mes - 1);
    if (periodo === 'elegir_mes') return opts.anio && opts.mes ? rangoMes(Number(opts.anio), Number(opts.mes)) : null;
    if (periodo === 'rango') return diaValido(opts.desde) && diaValido(opts.hasta) && opts.desde <= opts.hasta ? { desde: opts.desde, hasta: opts.hasta } : null;
    if (periodo === 'todo') return { desde: '', hasta: '' };
    return null;
  }

  function filtrar(ventas, r, canal) {
    return (ventas || []).filter(function (s) {
      if (!coincideCanal(s, canal)) return false;
      var dia = diaDeVenta(s);
      return !((r.desde && (!dia || dia < r.desde)) || (r.hasta && (!dia || dia > r.hasta)));
    });
  }

  function resumir(ventas, r, canal) {
    var elegidas = filtrar(ventas, r, canal);
    return {
      total: elegidas.reduce(function (n, s) { return n + (Number(s.amount) || 0); }, 0),
      cantidad: elegidas.length,
      sinFecha: (ventas || []).filter(function (s) { return coincideCanal(s, canal) && !diaDeVenta(s); }).length,
    };
  }

  var api = { CANALES: CANALES, canalDeVenta: canalDeVenta, diaBogota: diaBogota, diaDeVenta: diaDeVenta, rango: rango, filtrar: filtrar, resumir: resumir };
  if (typeof module === 'object' && module.exports) { module.exports = api; return; }

  // ── Interfaz ──
  var ventas = null, periodo = 'hoy';
  var $ = function (id) { return document.getElementById(id); };
  var dinero = function (n) { return '$' + Number(n || 0).toLocaleString('es-CO'); };
  var legible = function (d) { return d.slice(8) + '/' + d.slice(5, 7) + '/' + d.slice(0, 4); };

  function llenarAnios() {
    var sel = $('shAnio');
    var actual = Number(diaBogota(new Date()).slice(0, 4)), primero = actual;
    (ventas || []).forEach(function (s) { var y = Number(diaDeVenta(s).slice(0, 4)); if (y >= 2000 && y < primero) primero = y; });
    var elegido = sel.value || String(actual);
    sel.textContent = '';
    for (var y = actual; y >= primero; y--) sel.add(new Option(String(y), String(y)));
    sel.value = elegido;
    if (!sel.value) sel.value = String(actual);
  }

  function rangoActual() {
    return rango(periodo, { anio: $('shAnio').value, mes: $('shMes').value, desde: $('shDesde').value, hasta: $('shHasta').value });
  }
  function canalActual() { return $('shCanal') ? $('shCanal').value : 'todos'; }

  /** Sin filtro de fecha cuando todas es verdadero. El canal se conserva. */
  api.seleccion = function (todas) {
    var r = ventas && $('salesHistory') ? (todas ? { desde: '', hasta: '' } : rangoActual()) : null;
    var canal = canalActual();
    return r ? { rango: r, canal: canal, ventas: filtrar(ventas, r, canal) } : null;
  };

  function pintar() {
    if (!$('salesHistory')) return;
    $('shMesBox').hidden = periodo !== 'elegir_mes';
    $('shRangoBox').hidden = periodo !== 'rango';
    var r = rangoActual();
    var res = ventas && r ? resumir(ventas, r, canalActual()) : null;
    $('shTotal').textContent = res ? dinero(res.total) : '—';
    $('shCount').textContent = res ? String(res.cantidad) : '—';
    var texto;
    if (!ventas) texto = 'Cargando ventas…';
    else if (!r) texto = 'Elija una fecha inicial y una final (la inicial no puede ser posterior).';
    else if (!r.desde) texto = 'Todo el historial' + (res.sinFecha ? ' (incluye ' + res.sinFecha + ' sin fecha)' : '');
    else texto = r.desde === r.hasta ? 'Día ' + legible(r.desde) : 'Del ' + legible(r.desde) + ' al ' + legible(r.hasta);
    $('shPeriodo').textContent = texto;
    if ($('shExport')) $('shExport').disabled = !(res && res.cantidad);
    document.dispatchEvent(new CustomEvent('royota:ventas'));
    document.querySelectorAll('.sh-btn').forEach(function (b) {
      var activo = b.getAttribute('data-periodo') === periodo;
      b.classList.toggle('btn-primary', activo);
      b.classList.toggle('btn-ghost', !activo);
    });
  }

  function iniciar() {
    if (!$('salesHistory')) return;
    var hoy = diaBogota(new Date());
    MESES.forEach(function (n, i) { $('shMes').add(new Option(n, String(i + 1))); });
    $('shMes').value = String(Number(hoy.slice(5, 7)));
    llenarAnios();
    document.querySelectorAll('.sh-btn').forEach(function (b) {
      b.addEventListener('click', function () { periodo = b.getAttribute('data-periodo'); pintar(); });
    });
    ['shMes', 'shAnio', 'shDesde', 'shHasta', 'shCanal'].forEach(function (id) { $(id).addEventListener('change', pintar); });
    pintar();
  }

  api.setSales = function (lista) { ventas = lista || []; if ($('salesHistory')) { llenarAnios(); pintar(); } };
  root.salesHistory = api;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', iniciar); else iniciar();
})(typeof window === 'object' ? window : this);
