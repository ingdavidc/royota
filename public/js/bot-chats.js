/* Conversaciones del bot (solo lectura). Se consultan al abrir la sección, al cambiar las fechas o con «Actualizar». */
(function (root) {
  'use strict';
  var ZONA = 'America/Bogota', DIA = 86400000;
  var fecha = function (ms) { return new Date(ms).toLocaleDateString('en-CA', { timeZone: ZONA }); };
  var hora = function (ms) { return new Date(ms).toLocaleTimeString('es-CO', { timeZone: ZONA, hour: 'numeric', minute: '2-digit' }); };
  function dia(ms, ahora) {
    var f = fecha(ms);
    if (f === fecha(ahora)) return 'Hoy';
    if (f === fecha(ahora - DIA)) return 'Ayer';
    return new Date(ms).toLocaleDateString('es-CO', { timeZone: ZONA, day: 'numeric', month: 'short' });
  }
  function numero(who) { var c = /^57(3\d{2})(\d{3})(\d{4})$/.exec(who || ''); return c ? c.slice(1).join(' ') : who ? '+' + who : ''; }
  function titulo(c) { return [c.name, numero(c.who) || 'número oculto por WhatsApp'].filter(Boolean).join(' · '); }
  var plano = function (s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''); };
  function filtrar(chats, texto, tipo) {
    var t = plano(texto).trim(), n = t.replace(/[\s+-]/g, '');
    return chats.filter(function (c) {
      return (!tipo || c.kind === tipo) && (!t || plano(c.name).indexOf(t) >= 0 || (/^\d+$/.test(n) && String(c.who).indexOf(n) >= 0));
    });
  }
  if (typeof module === 'object' && module.exports) { module.exports = { dia: dia, numero: numero, titulo: titulo, filtrar: filtrar }; return; }

  var $ = function (id) { return document.getElementById(id); };
  var panel = $('chatPanel'), chats = [], abierto = '', pedido = 0, leido = 0, pie = '';
  if (!panel) return;
  // Todo el texto entra con textContent: lo que escriba un cliente nunca se interpreta como código.
  function nodo(tag, clase, texto) { var e = document.createElement(tag); if (clase) e.className = clase; if (texto !== undefined) e.textContent = texto; return e; }
  function vacio(caja, texto) { caja.textContent = ''; caja.appendChild(nodo('div', 'chat-empty', texto)); }

  function lista() {
    var caja = $('chatList'), ver = filtrar(chats, $('chatSearch').value, $('chatKind').value), ahora = Date.now();
    if (!ver.length) { vacio(caja, chats.length ? 'Ningún chat coincide con la búsqueda.' : 'No hay conversaciones guardadas en esas fechas.'); return; }
    caja.textContent = '';
    ver.forEach(function (c) {
      var b = nodo('button', 'chat-item' + (c.key === abierto ? ' on' : '')), fila = nodo('div', 'chat-row'), ms = Date.parse(c.last_at), d = dia(ms, ahora);
      b.type = 'button';
      fila.appendChild(nodo('strong', '', c.name || numero(c.who) || 'Sin nombre')); fila.appendChild(nodo('span', '', d === 'Hoy' ? hora(ms) : d)); b.appendChild(fila);
      var u = nodo('div', 'chat-last'); u.appendChild(nodo('span', 'chat-tag', c.kind === 'vendedor' ? 'Vendedor' : 'Cliente'));
      u.appendChild(document.createTextNode((c.last_from === 'b' ? 'Bot: ' : '') + c.last_text)); b.appendChild(u);
      b.addEventListener('click', function () { abrir(c); });
      var item = nodo('div'); item.setAttribute('role', 'listitem'); item.appendChild(b); caja.appendChild(item);
    });
  }

  function abrir(c) {
    var este = ++leido, caja = $('chatMsgs');
    abierto = c.key; lista(); $('chatBox').classList.add('open');
    $('chatTitle').textContent = titulo(c); vacio(caja, 'Consultando…');
    root.httpApiFetch('GET', '/api/whatsapp/chats/' + encodeURIComponent(c.key)).then(function (r) {
      if (este !== leido) return;
      if (!r || !Array.isArray(r.messages)) throw new Error('sin datos');
      caja.textContent = '';
      var antes = '', ahora = Date.now();
      r.messages.forEach(function (m) {
        var d = dia(m.at, ahora);
        if (d !== antes) { caja.appendChild(nodo('div', 'chat-day', d)); antes = d; }
        var g = nodo('div', 'chat-msg' + (m.from === 'b' ? ' bot' : ''), m.text); g.appendChild(nodo('time', '', (m.from === 'b' ? 'Bot · ' : '') + hora(m.at))); caja.appendChild(g);
      });
      caja.scrollTop = caja.scrollHeight;
    }).catch(function (e) { if (este === leido) vacio(caja, (e && e.error) || 'No se pudo abrir la conversación.'); });
  }

  function cargar() {
    var este = ++pedido, desde = $('chatFrom').value, hasta = $('chatTo').value;
    if (!desde || !hasta || desde > hasta) { $('chatNotice').textContent = 'Revisa las fechas: «Desde» debe ser anterior a «Hasta».'; return; }
    $('chatNotice').textContent = 'Consultando…';
    root.httpApiFetch('GET', '/api/whatsapp/chats?from=' + desde + '&to=' + hasta).then(function (r) {
      if (este !== pedido) return;
      if (!r || !Array.isArray(r.chats)) throw new Error('sin datos');
      chats = r.chats; lista();
      pie = (r.enabled ? '' : 'El historial está apagado. ') + (r.truncated ? 'Son muchos chats: se muestran los más recientes. Acorta las fechas para ver el resto. ' : '');
      $('chatNotice').textContent = pie + 'Se guardan 30 días. El PIN y los códigos de las fichas aparecen ocultos.';
    }).catch(function (e) { if (este === pedido) $('chatNotice').textContent = (e && e.error) || 'No se pudieron consultar las conversaciones.'; });
  }

  function fechas() {
    var hoy = fecha(Date.now()), min = fecha(Date.now() - 30 * DIA);
    [$('chatFrom'), $('chatTo')].forEach(function (i) { i.min = min; i.max = hoy; });
    if (!$('chatTo').value) { $('chatTo').value = hoy; $('chatFrom').value = fecha(Date.now() - 6 * DIA); }
  }
  vacio($('chatMsgs'), 'Elige un chat para ver la conversación.');
  panel.addEventListener('toggle', function () { if (panel.open) { fechas(); cargar(); } });
  $('chatRefresh').addEventListener('click', function () { fechas(); cargar(); if (abierto && $('chatBox').classList.contains('open')) { var c = chats.filter(function (x) { return x.key === abierto; })[0]; if (c) abrir(c); } });
  $('chatFrom').addEventListener('change', cargar); $('chatTo').addEventListener('change', cargar);
  $('chatSearch').addEventListener('input', lista); $('chatKind').addEventListener('change', lista);
  $('chatBack').addEventListener('click', function () { leido++; abierto = ''; $('chatBox').classList.remove('open'); lista(); });
})(typeof window === 'object' ? window : this);
