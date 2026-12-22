(function (root) {
  'use strict';

  var DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  var LABELS = ['Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo'];
  var clock = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Bogota', weekday: 'short', hour: '2-digit', hourCycle: 'h23'
  });

  function localSlot(sale) {
    var time = sale && sale.created_at;
    if (time && typeof time.toDate === 'function') time = time.toDate();
    if (typeof time === 'string') {
      if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(time)) {
        time = time.replace(' ', 'T') + 'Z';
      } else if (!/T\d{2}:\d{2}.*(?:Z|[+-]\d{2}:\d{2})$/.test(time)) return null;
    }
    if (time == null) return null;
    var date = new Date(time);
    if (!Number.isFinite(date.getTime())) return null;
    var parts = clock.formatToParts(date);
    var day = DAYS.indexOf(parts.find(function (part) { return part.type === 'weekday'; }).value);
    var hour = Number(parts.find(function (part) { return part.type === 'hour'; }).value);
    return { day: day, hour: hour };
  }

  function summarize(sales) {
    var cells = Array.from({ length: 24 }, function () {
      return Array.from({ length: 7 }, function () { return { count: 0, amount: 0 }; });
    });
    var missing = 0;
    var included = 0;
    (sales || []).forEach(function (sale) {
      var slot = localSlot(sale);
      if (!slot) { missing++; return; }
      var amount = Number(sale.amount);
      var cell = cells[slot.hour][slot.day];
      cell.count++;
      cell.amount += Number.isFinite(amount) ? amount : 0;
      included++;
    });
    return { cells: cells, missing: missing, included: included };
  }

  if (typeof module === 'object' && module.exports) { module.exports = { summarize: summarize }; return; }

  var panel = document.getElementById('salesHeatMap');
  if (!panel) return;
  var metric = document.getElementById('heatMetric');
  var money = { format: function (n) { n = Math.round(Number(n) || 0); return (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('es-CO'); } };

  function render() {
    if (!panel.open) return;
    var status = document.getElementById('heatStatus');
    var table = document.getElementById('heatTable');
    var body = document.getElementById('heatBody');
    var selection = root.salesHistory.seleccion();
    table.hidden = true;
    body.textContent = '';
    if (!selection) { status.textContent = 'Selecciona un período válido en el historial.'; return; }
    var data = summarize(selection.ventas);
    status.textContent = data.included + ' ventas con hora en el período y canal seleccionados.' +
      (data.missing ? ' Sin hora disponible: ' + data.missing + '.' : '');
    if (!data.included) return;
    var key = metric.value === 'amount' ? 'amount' : 'count';
    var peak = Math.max(1, ...data.cells.flat().map(function (cell) { return cell[key]; }));
    data.cells.forEach(function (week, hour) {
      var row = document.createElement('tr');
      var header = document.createElement('th');
      var label = String(hour).padStart(2, '0') + ':00';
      header.scope = 'row';
      header.textContent = label;
      row.appendChild(header);
      week.forEach(function (cell, day) {
        var item = document.createElement('td');
        var value = cell[key];
        item.textContent = value ? (key === 'amount' ? money.format(value) : String(value)) : '—';
        item.title = LABELS[day] + ' ' + label + ': ' + cell.count + ' ventas, ' + money.format(cell.amount);
        if (value > 0) item.style.backgroundColor = 'rgba(0, 212, 255, ' + (0.08 + 0.32 * value / peak) + ')';
        row.appendChild(item);
      });
      body.appendChild(row);
    });
    table.hidden = false;
  }

  metric.addEventListener('change', render);
  panel.addEventListener('toggle', render);
  document.addEventListener('royota:ventas', render);
})(typeof window === 'object' ? window : this);
