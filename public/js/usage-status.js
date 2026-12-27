/* Consumo diario de la base de datos (solo lectura). Pide un dato al servidor al abrir el Centro de monitoreo técnico. */
(function (root) {
  'use strict';
  var panel = document.getElementById('technicalPanel'), box = document.getElementById('usageBox');
  if (!panel || !box) return;
  var last = 0;
  var n = function (v) { return Number(v || 0).toLocaleString('es-CO'); };

  function line(text, className) {
    var p = document.createElement('p');
    p.textContent = text; p.style.margin = '4px 0'; if (className) p.className = className;
    box.appendChild(p);
  }
  function draw(u) {
    box.textContent = '';
    line('Cupo gratis usado hoy: ' + n(u.percent) + ' %', u.percent >= 85 ? 'c-red' : u.percent >= 60 ? 'c-yellow' : 'c-green');
    line('Lecturas: ' + n(u.total.reads) + ' de ' + n(u.limits.reads) + ' · Escrituras: ' + n(u.total.writes) + ' de ' + n(u.limits.writes));
    if (u.errors429) line('La base rechazó ' + n(u.errors429) + ' consultas por cupo.', 'c-red');
    if (!u.complete) line('El servidor acaba de reiniciar: la suma del día se completa en unos 2 minutos.');
    line('Se renueva en la madrugada. No incluye lo que consulta este panel desde el navegador, así que el uso real es algo mayor.');
  }
  function load() {
    if (Date.now() - last < 30000) return;
    last = Date.now();
    box.textContent = 'Consultando…';
    root.httpApiFetch('GET', '/api/mikrotik/firestore-usage').then(function (r) {
      if (!r || !r.usage) throw new Error('sin datos');
      draw(r.usage);
    }).catch(function () { box.textContent = 'No se pudo consultar el consumo.'; });
  }
  panel.addEventListener('toggle', function () { if (panel.open) load(); });
  document.getElementById('techRefresh').addEventListener('click', load);
})(window);
