/* Intentos de compra en línea y hasta dónde llegó cada uno (solo lectura). Se consulta al abrir el Centro de monitoreo técnico. */
(function (root) {
  'use strict';
  var panel = document.getElementById('technicalPanel'), body = document.getElementById('attemptsBody'), notice = document.getElementById('attemptsNotice');
  if (!panel || !body || !notice) return;
  var last = 0;
  var hour = new Intl.DateTimeFormat('es-CO', { timeZone: 'America/Bogota', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

  function load() {
    if (Date.now() - last < 30000) return;
    last = Date.now();
    notice.textContent = 'Consultando…';
    root.httpApiFetch('GET', '/api/payments/wompi/attempts').then(function (r) {
      if (!r || !Array.isArray(r.attempts)) throw new Error('sin datos');
      body.textContent = '';
      r.attempts.forEach(function (a) {
        var row = body.insertRow();
        [hour.format(new Date(a.created_at)), a.plan + ' · $' + Number(a.amount || 0).toLocaleString('es-CO'), a.result].forEach(function (text) { row.insertCell().textContent = text; });
      });
      notice.textContent = r.attempts.length ? '' : 'No hubo intentos en las últimas 48 horas.';
    }).catch(function () { notice.textContent = 'No se pudieron consultar los intentos.'; });
  }
  panel.addEventListener('toggle', function () { if (panel.open) load(); });
  document.getElementById('techRefresh').addEventListener('click', load);
})(window);
