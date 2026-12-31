/* Consumo de internet por día (solo lectura). Se consulta al abrir el panel; no usa la base de datos desde el navegador. */
(function (root) {
  'use strict';
  var nodo = typeof module === 'object' && module.exports;
  var MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
  var num = function (v, d) { return Number(v || 0).toLocaleString('es-CO', { maximumFractionDigits: d === undefined ? 0 : d }); };

  function datos(bytes) {
    var gb = Number(bytes || 0) / 1e9;
    return gb >= 1000 ? num(gb / 1000, 2) + ' TB' : gb >= 1 ? num(gb, gb < 10 ? 1 : 0) + ' GB' : num(gb * 1000) + ' MB';
  }
  function hora(h) { return h === null || h === undefined ? '—' : (h % 12 || 12) + (h < 12 ? ' a. m.' : ' p. m.'); }
  function tiempo(min) { return !min ? '0 min' : min < 60 ? min + ' min' : Math.floor(min / 60) + ' h' + (min % 60 ? ' ' + min % 60 + ' min' : ''); }
  function dia(d) { return Number(d.slice(8)) + ' ' + MESES[Number(d.slice(5, 7)) - 1]; }

  function consejo(a, plan) {
    var de = a.days === 1 ? 'el único día medido' : 'los últimos ' + a.days + ' días medidos';
    if (a.level === 'ampliar') return { icono: '🔴', texto: 'Conviene ampliar el plan: en ' + a.full_days + ' de ' + de + ' los ' + num(plan) + ' megas estuvieron casi llenos 30 minutos o más.' };
    if (a.level === 'atencion') return { icono: '🟡', texto: 'Para vigilar: en ' + a.full_days + ' de ' + de + ' los ' + num(plan) + ' megas estuvieron casi llenos 30 minutos o más.' };
    if (a.level === 'alcanza') return { icono: '🟢', texto: 'El plan de ' + num(plan) + ' megas alcanza: no se ha llenado por ratos largos en ' + de + '.' };
    return { icono: '⏳', texto: 'Midiendo: hacen falta al menos 3 días para saber si los ' + num(plan) + ' megas alcanzan.' };
  }

  /** Escala que siempre deja ver la línea del plan. */
  function escala(dias, plan) { return Math.max(plan, Math.max.apply(null, dias.map(function (d) { return d.peak_down; }).concat(0))) * 1.12; }

  var api = { datos: datos, hora: hora, tiempo: tiempo, consejo: consejo, escala: escala };
  if (nodo) { module.exports = api; return; }

  var $ = function (id) { return document.getElementById(id); };
  var panel = $('netPanel'), last = 0, pedido = 0, vista = null;
  if (!panel) return;
  var SVG = 'http://www.w3.org/2000/svg';
  function el(tag, attrs, texto) {
    var e = document.createElementNS(SVG, tag);
    Object.keys(attrs).forEach(function (k) { e.setAttribute(k, attrs[k]); });
    if (texto !== undefined) e.textContent = texto;
    return e;
  }

  function grafico(r) {
    var caja = $('netChart'); caja.textContent = '';
    var W = Math.max(280, caja.clientWidth || 600), H = 200, izq = 34, abajo = 22, arriba = 8, der = 4;
    var total = new Date(Number(r.month.slice(0, 4)), Number(r.month.slice(5)), 0).getDate();
    var paso = (W - izq - der) / total, ancho = Math.min(24, Math.max(3, paso - 2)), max = escala(r.days, r.plan_mbps);
    var y = function (v) { return arriba + (H - arriba - abajo) * (1 - v / max); };
    var svg = el('svg', { width: '100%', height: H, viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': 'Velocidad máxima de bajada de cada día frente al plan contratado. Los valores están en la tabla.' });
    [0, 0.5, 1].forEach(function (p) {
      var v = r.plan_mbps * p;
      svg.appendChild(el('line', { x1: izq, x2: W - der, y1: y(v), y2: y(v), stroke: p === 1 ? 'rgba(255,255,255,.55)' : 'rgba(255,255,255,.1)', 'stroke-width': 1, 'stroke-dasharray': p === 1 ? '5 4' : 'none' }));
      svg.appendChild(el('text', { x: izq - 6, y: y(v) + 4, 'text-anchor': 'end', 'font-size': 11, fill: 'var(--text2)' }, num(v)));
    });
    var aviso = document.createElement('div');
    aviso.style.cssText = 'position:absolute;display:none;pointer-events:none;background:var(--bg0);border:1px solid var(--border);border-radius:6px;padding:6px 9px;font-size:12px;white-space:pre-line;z-index:2';
    r.days.forEach(function (d) {
      var n = Number(d.day.slice(8)), x = izq + paso * (n - 1), t = y(d.peak_down), base = y(0), alto = base - t, rr = Math.min(4, ancho / 2, alto), bx = x + (paso - ancho) / 2;
      var barra = el('path', { d: 'M' + bx + ' ' + base + 'v' + -(alto - rr) + 'q0 ' + -rr + ' ' + rr + ' ' + -rr + 'h' + (ancho - 2 * rr) + 'q' + rr + ' 0 ' + rr + ' ' + rr + 'v' + (alto - rr) + 'z', fill: '#3987e5' });
      var zona = el('rect', { x: x, y: arriba, width: paso, height: H - arriba - abajo, fill: 'transparent' });
      var ver = function () {
        aviso.textContent = dia(d.day) + '\nPico: ' + num(d.peak_down, 1) + ' megas, ' + hora(d.peak_hour) + '\nDescarga: ' + datos(d.down_bytes) + '\nCasi lleno: ' + tiempo(d.full_min);
        aviso.style.display = 'block'; barra.setAttribute('fill', '#6da7ec');
        aviso.style.left = Math.max(0, Math.min((x + paso / 2) * caja.clientWidth / W - aviso.offsetWidth / 2, caja.clientWidth - aviso.offsetWidth)) + 'px'; aviso.style.top = '0px';
      };
      zona.addEventListener('pointerenter', ver); zona.addEventListener('pointerdown', ver);
      zona.addEventListener('pointerleave', function () { aviso.style.display = 'none'; barra.setAttribute('fill', '#3987e5'); });
      svg.appendChild(barra); svg.appendChild(zona);
    });
    for (var n = 1; n <= total; n += paso < 16 ? 5 : 2) svg.appendChild(el('text', { x: izq + paso * (n - 0.5), y: H - 6, 'text-anchor': 'middle', 'font-size': 11, fill: 'var(--text2)' }, n));
    caja.appendChild(svg); caja.appendChild(aviso);
    var nota = document.createElement('div');
    nota.style.cssText = 'font-size:12px;color:var(--text2)';
    nota.textContent = 'En megas. Línea punteada: los ' + num(r.plan_mbps) + ' megas contratados.';
    caja.appendChild(nota);
  }

  function pintar(r) {
    vista = r;
    var enCurso = r.month === r.today.slice(0, 7), hoy = r.days.filter(function (d) { return d.day === r.today; })[0];
    var top = r.days.reduce(function (m, d) { return !m || d.peak_down > m.peak_down ? d : m; }, null), ref = enCurso ? hoy : top;
    var suma = r.days.reduce(function (s, d) { return s + d.down_bytes; }, 0), c = consejo(r.advice, r.plan_mbps);
    $('netMonth').value = r.month; $('netMonth').max = r.today.slice(0, 7);
    $('netAdvice').textContent = c.icono + ' ' + c.texto;
    $('netPeakLabel').textContent = enCurso ? 'Pico de hoy' : 'Pico del mes';
    $('netPeak').textContent = ref ? num(ref.peak_down) + ' megas' : '—';
    $('netDownLabel').textContent = enCurso ? 'Descargado hoy' : 'Descargado ese día';
    $('netDown').textContent = ref ? datos(ref.down_bytes) : '—';
    $('netTotal').textContent = r.days.length ? datos(suma) : '—';
    var completos = r.days.filter(function (d) { return d.day !== r.today; });
    $('netAvg').textContent = completos.length ? datos(completos.reduce(function (s, d) { return s + d.down_bytes; }, 0) / completos.length) : '—';
    var filas = $('netRows'); filas.textContent = '';
    r.days.slice().reverse().forEach(function (d) {
      var tr = filas.insertRow();
      [dia(d.day) + (d.day === r.today ? ' (en curso)' : ''), datos(d.down_bytes), datos(d.up_bytes), num(d.peak_down, 1) + ' megas (' + num(d.peak_down / r.plan_mbps * 100) + ' %)', hora(d.peak_hour), tiempo(d.full_min), num(d.max_users)].forEach(function (t) { tr.insertCell().textContent = t; });
    });
    $('netDetail').hidden = !r.days.length;
    if (r.days.length) grafico(r);
    var visto = r.last_at ? 'Último dato del MikroTik: ' + new Date(r.last_at).toLocaleTimeString('es-CO', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Bogota' }).replace(/\.$/, '') + '. ' : 'El MikroTik aún no envía el primer dato. ';
    $('netNotice').textContent = (r.enabled ? visto : 'La medición está apagada. ') + (r.days.length ? '«Casi lleno» es por encima del 80 % del plan. El pico es el promedio del minuto más cargado.' : 'No hay datos de este mes.');
  }

  function cargar(mes) {
    var este = ++pedido; last = Date.now();
    $('netNotice').textContent = 'Consultando…';
    root.httpApiFetch('GET', '/api/mikrotik/internet-usage' + (mes ? '?month=' + encodeURIComponent(mes) : '')).then(function (r) {
      if (este !== pedido) return;
      if (!r || !Array.isArray(r.days)) throw new Error('sin datos');
      pintar(r);
    }).catch(function () { if (este === pedido) $('netNotice').textContent = 'No se pudo consultar el consumo de internet.'; });
  }
  panel.addEventListener('toggle', function () { if (panel.open && Date.now() - last > 60000) cargar($('netMonth').value); });
  $('netMonth').addEventListener('change', function () { if ($('netMonth').value) cargar($('netMonth').value); });
  $('netRefresh').addEventListener('click', function () { cargar($('netMonth').value); });
  root.addEventListener('resize', function () { if (panel.open && vista && vista.days.length) grafico(vista); });
})(typeof window === 'object' ? window : this);
