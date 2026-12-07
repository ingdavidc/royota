/* ROYOTA — rotación del token de Cloud SYNC. Pegar completo en F12 > Console del panel con sesión.
   Se pega dos veces: (1) con MIKROTIK_SYNC_TOKEN_NEXT en Render, cambia el token en el router;
   (2) después de dejar el token nuevo como MIKROTIK_SYNC_TOKEN, comprueba el cierre. No muestra ningún token. */
(async () => {
  const B = 'https://royota-bot.onrender.com';
  const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
  const decir = (m) => console.log('[TOKEN] ' + m);
  const PARA = (m) => { throw new Error('DETENIDO: ' + m); };
  async function api(m, p) {
    const t = await firebase.auth().currentUser.getIdToken();
    const r = await fetch(B + p, { method: m, headers: { Authorization: 'Bearer ' + t } });
    let d = null; try { d = await r.json(); } catch (_) {}
    return { s: r.status, d };
  }
  async function diagnostico() {
    const t = await api('POST', '/api/mikrotik/audit-trigger');
    if (t.s !== 200) PARA('no se pudo pedir el diagnóstico (' + t.s + ')');
    decir('leyendo el router (1 a 3 minutos)…');
    for (let i = 0; i < 30; i++) {
      await dormir(10000);
      const r = await api('GET', '/api/mikrotik/audit-report');
      if (r.d && r.d.done && r.d.report && r.d.id === t.d.id) return r.d.report;
    }
    PARA('el router no entregó el diagnóstico');
  }
  const CLAVES = ['SYNC_SCHED', 'SYNC_TLS_INSEGURO', 'SYNC_TOKEN_EN_URL', 'CB_RESPALDO_OK', 'CB_TOKEN_COINCIDE'];
  const sano = (r) => r.SYNC_SCHED === 1 && r.SYNC_TLS_INSEGURO === 0 && r.SYNC_TOKEN_EN_URL === 0 && r.CB_RESPALDO_OK === 1 && r.CB_TOKEN_COINCIDE === 1;
  async function pulsoEstable() {
    decir('comprobando el pulso (3 minutos)…');
    const vistos = new Set();
    for (let i = 0; i < 10; i++) {
      const r = await api('GET', '/api/mikrotik/test');
      const v = r.d && r.d.lastSeen;
      if (!v || Date.now() - new Date(v).getTime() >= 90000) PARA('sin pulso reciente');
      vistos.add(v);
      if (i < 9) await dormir(20000);
    }
    if (vistos.size < 3) PARA('el pulso no avanza');
  }
  const estado = async () => { const r = await api('GET', '/api/mikrotik/sync/token/status'); if (r.s !== 200) PARA('el servidor aún no tiene la rotación publicada (' + r.s + ')'); return r.d; };

  const e = await estado();
  const cambiado = localStorage.getItem('royota_token_cambiado');

  if (!e.listo) { // Fase 2: ya no existe el token "siguiente" en Render
    if (!cambiado) PARA('falta MIKROTIK_SYNC_TOKEN_NEXT en Render; no se cambió nada');
    await pulsoEstable();
    const r = await diagnostico();
    decir(CLAVES.map((k) => k + '=' + r[k]).join('  '));
    if (!sano(r)) PARA('el router no quedó como se esperaba');
    decir('✔ ROTACIÓN CERRADA: el router comunica y el token anterior ya no sirve.');
    return;
  }

  // Fase 1
  await pulsoEstable();
  let r = await diagnostico();
  decir(CLAVES.map((k) => k + '=' + r[k]).join('  '));
  if (!sano(r)) PARA('no se cumplen las condiciones; no se cambió nada');
  if (!cambiado || e.state !== 'idle') {
    const a = await api('POST', '/api/mikrotik/sync/token/arm');
    if (a.s !== 200) PARA('no se pudo armar (' + a.s + ')');
    decir('rotación armada; esperando un pulso con el token nuevo…');
    let fin = null;
    for (let i = 0; i < 36 && !fin; i++) {
      await dormir(10000);
      const s = await estado();
      if (['ok', 'failed', 'unconfirmed'].includes(s.state)) fin = s;
    }
    if (!fin || fin.state !== 'ok') PARA('el router no confirmó (' + (fin ? fin.state : 'sin respuesta') + '). NO cambie variables en Render: ambos tokens siguen válidos');
    await pulsoEstable();
    r = await diagnostico();
    decir(CLAVES.map((k) => k + '=' + r[k]).join('  '));
    if (!sano(r)) PARA('el router quedó a medias. NO cambie variables en Render: ambos tokens siguen válidos');
  }
  // Nunca autorizar la revocación sin un pulso RECIENTE autenticado con el token nuevo.
  const uso = (await estado()).tokenNuevoVisto;
  if (!uso || Date.now() - new Date(uso).getTime() >= 90000) PARA('no consta un pulso reciente con el token nuevo. NO cambie variables en Render');
  decir('✔ el router está usando el token nuevo (último pulso con él: ' + new Date(uso).toLocaleTimeString('es-CO') + ')');
  localStorage.setItem('royota_token_cambiado', '1');
  decir('✔ FASE 1 COMPLETA. Ahora, en Render y en un solo guardado: MIKROTIK_SYNC_TOKEN = token nuevo y borrar MIKROTIK_SYNC_TOKEN_NEXT. Espere "Live" y vuelva a pegar este archivo.');
})().catch((e) => console.log('[TOKEN] ' + e.message));
