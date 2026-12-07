/* ROYOTA — SOLO el paso 5 (filtro de cortesía/pago). Pegar completo en F12 > Console del panel con sesión.
   Pegarlo ES la autorización para instalar: no abre ventanas. No ejecuta los pasos 1 a 4.
   Reversión: ROYOTA_REVERTIR_PAGO() */
(async () => {
  const B = 'https://royota-bot.onrender.com';
  const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
  const decir = (m) => console.log('[PASO 5] ' + m);
  const PARA = (m) => { throw new Error('DETENIDO: ' + m); };
  async function api(m, p) {
    const t = await firebase.auth().currentUser.getIdToken();
    const r = await fetch(B + p, { method: m, headers: { Authorization: 'Bearer ' + t } });
    let d = null; try { d = await r.json(); } catch (_) {}
    return { s: r.status, d };
  }
  window.ROYOTA_REVERTIR_PAGO = async () => console.log((await api('POST', '/api/mikrotik/payment-access/rollback')).d);
  const estado = async () => { const e = await api('GET', '/api/mikrotik/instalacion/estado'); if (e.s !== 200) PARA('el servidor respondió ' + e.s); return e.d; };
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
  const ver = (r) => decir(['PAGO_FILTRO', 'FASTTRACK_ACTIVO', 'IPV6_BRIDGE', 'WG_PORTAL', 'SYNC_SCHED'].map((k) => k + '=' + r[k]).join('  '));

  const pulso = async () => {
    const r = await api('GET', '/api/mikrotik/test');
    const visto = r.d && r.d.lastSeen;
    return { visto, edad: visto ? Math.round((Date.now() - new Date(visto).getTime()) / 1000) : null, uptime: r.d && r.d.uptime };
  };
  async function sincronizacionEstable() {
    decir('comprobando que Cloud SYNC está estable (3 minutos)…');
    const vistos = new Set();
    for (let i = 0; i < 10; i++) {
      const p = await pulso();
      if (p.edad === null || p.edad >= 90) PARA('sin pulso reciente (hace ' + p.edad + ' s); no se instaló nada');
      vistos.add(p.visto);
      if (i < 9) await dormir(20000);
    }
    if (vistos.size < 3) PARA('el pulso no avanza (' + vistos.size + ' en 3 minutos); no se instaló nada');
    const inv = await api('GET', '/api/mikrotik/inventory-reconciliation');
    if (!(inv.d && inv.d.sync && inv.d.sync.authViaHeader)) PARA('el último pulso no usa el SYNC nuevo (token en cabecera); no se instaló nada');
    decir('✔ pulso estable: ' + vistos.size + ' pulsos en 3 minutos, token en cabecera.');
  }

  if (window.ROYOTA_PASO5_EN_CURSO) PARA('ya se está ejecutando en esta pestaña');
  window.ROYOTA_PASO5_EN_CURSO = true;
  try {
    const e = await estado();
    if (!e.interruptores.ENABLE_PAYMENT_ACCESS_INSTALL) PARA('falta ENABLE_PAYMENT_ACCESS_INSTALL=true en Render; no se cambió nada');
    await sincronizacionEstable();
    let rep = await diagnostico();
    ver(rep);
    decir('SYNC_TLS_INSEGURO=' + rep.SYNC_TLS_INSEGURO + '  SYNC_TOKEN_EN_URL=' + rep.SYNC_TOKEN_EN_URL);
    if (rep.SYNC_TLS_INSEGURO !== 0 || rep.SYNC_TOKEN_EN_URL !== 0 || rep.SYNC_SCHED !== 1) PARA('Cloud SYNC no está en el estado seguro esperado; no se instaló nada');
    if (rep.PAGO_FILTRO === 1) decir('el filtro ya está instalado; no se reinstala.');
    else {
      if (rep.FASTTRACK_ACTIVO !== 0) PARA('FastTrack está activo; no se cambió nada');
      if (rep.IPV6_BRIDGE !== 0) PARA('hay IPv6 en el hotspot; no se cambió nada');
      if (!(rep.WG_PORTAL >= 2)) PARA('faltan entradas del portal en Walled Garden; no se cambió nada');
      const a = await api('POST', '/api/mikrotik/payment-access/arm');
      if (a.s !== 200) PARA('no se pudo armar (' + a.s + ')');
      decir('instalación armada; esperando la confirmación del router (no cierre ni recargue la pestaña)…');
      let fin = null;
      for (let i = 0; i < 36 && !fin; i++) {
        await dormir(10000);
        const p = (await estado()).pagoWifi;
        if (p.ready || ['fasttrack', 'ipv6'].includes(p.state)) fin = p;
      }
      rep = await diagnostico();
      ver(rep);
      if (!fin || !fin.ready || rep.PAGO_FILTRO !== 1) PARA('filtro no confirmado. No repita; copie esta salida a Claude. Reversión: ROYOTA_REVERTIR_PAGO()');
      decir('✔ filtro instalado y confirmado por el router.');
    }
    decir('comprobando que la confirmación se mantiene (4 minutos)…');
    await dormir(240000);
    const p = (await estado()).pagoWifi;
    decir('ready=' + p.ready + ' estado=' + p.state + ' última confirmación=' + p.lastConfirmed);
    if (!p.ready) PARA('la confirmación no se renueva: revise ENABLE_PAYMENT_ACCESS_PROBE=true en Render; copie esta salida a Claude');
    const fin = await pulso();
    decir('pulso hace ' + fin.edad + ' s, uptime=' + fin.uptime);
    if (fin.edad === null || fin.edad >= 90) PARA('el filtro quedó instalado pero el pulso no está al día; copie esta salida a Claude');
    decir('✔ PASO 5 COMPLETO. Falta la prueba con un teléfono real.');
  } finally { window.ROYOTA_PASO5_EN_CURSO = false; }
})().catch((e) => console.log('[PASO 5] ' + e.message));
