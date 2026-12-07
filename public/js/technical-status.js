(function (root) {
  'use strict';

  var panel = document.getElementById('technicalPanel');
  if (!panel) return;
  var body = document.getElementById('techBody');
  var refresh = document.getElementById('techRefresh');
  var notice = document.getElementById('techNotice');
  var lastAttempt = 0;
  var states = {
    backend: ['Backend', 'Disponible', 'Respuesta degradada'],
    cloud: ['Cloud SYNC', 'Pulso reciente', 'Sin pulso reciente'],
    whatsapp: ['WhatsApp', 'Conectado', 'Sin conexión'],
    wompi: ['Wompi', 'Habilitado', 'No habilitado'],
  };
  var format = new Intl.DateTimeFormat('es-CO', {
    timeZone: 'America/Bogota', dateStyle: 'short', timeStyle: 'short',
  });

  function draw(data) {
    body.textContent = '';
    Object.entries(states).forEach(function (item) {
      var key = item[0];
      var labels = item[1];
      var entry = data && data[key];
      var active = entry && entry.state === 'active';
      var inactive = entry && entry.state === 'inactive';
      var detail = '—';
      if (key === 'cloud' && entry && entry.lastSeen) detail = 'Último pulso: ' + format.format(new Date(entry.lastSeen));
      if (key === 'wompi' && entry && entry.mode) detail = entry.mode === 'production' ? 'Producción' : 'Pruebas';
      var row = document.createElement('tr');
      [labels[0], active ? labels[1] : inactive ? labels[2] : 'Sin confirmar', detail].forEach(function (text, index) {
        var cell = document.createElement('td');
        cell.textContent = text;
        if (index === 1) cell.className = active ? 'c-green' : inactive ? 'c-yellow' : '';
        row.appendChild(cell);
      });
      body.appendChild(row);
    });
  }

  async function load() {
    if (refresh.disabled || Date.now() - lastAttempt < 30000) return;
    lastAttempt = Date.now();
    refresh.disabled = true;
    notice.textContent = 'Consultando servicios…';
    var deadline;
    try {
      var timeout = new Promise(function (_resolve, reject) { deadline = setTimeout(reject, 12000); });
      var status = await Promise.race([root.httpApiFetch('GET', '/api/technical-status'), timeout]);
      if (!status || !Number.isFinite(Date.parse(status.checkedAt))) throw new Error('Invalid reading');
      draw(status);
      notice.textContent = 'Consulta: ' + format.format(new Date(status.checkedAt)) + ' (hora Colombia).';
    } catch (error) {
      draw(null);
      notice.textContent = error && error.status === 403 ? 'Consulta reservada para superadministración.' : 'No se pudo confirmar el estado.';
    } finally {
      clearTimeout(deadline);
      refresh.disabled = false;
    }
  }

  draw(null);
  panel.addEventListener('toggle', function () { if (panel.open) load(); });
  refresh.addEventListener('click', load);
})(typeof window === 'object' ? window : this);
