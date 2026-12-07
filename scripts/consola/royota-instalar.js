/* ROYOTA — instalación por etapas desde la consola del panel (sesión ya iniciada; el token no sale del navegador).
   Pegar completo en F12 > Console. Cada vez detecta el estado REAL del router y hace solo el siguiente paso pendiente,
   con confirmación. Si algo no cuadra se detiene sin repetir. Reversión: ROYOTA_REVERTIR('etapa5' | 'pago' | 'canalb'). */
(async () => {
  const B = 'https://royota-bot.onrender.com';
  const dormir = (ms) => new Promise((r) => setTimeout(r, ms));
  const PARA = (m) => { throw new Error('DETENIDO: ' + m + ' (no repita nada; copie esta salida a Claude)'); };
  async function api(m, p, body) {
    const t = await firebase.auth().currentUser.getIdToken();
    const r = await fetch(B + p, { method: m, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    let d = null; try { d = await r.json(); } catch (_) {}
    return { s: r.status, d };
  }
  window.ROYOTA_REVERTIR = async (que) => {
    const ruta = { etapa5: '/api/mikrotik/etapa5/undo', pago: '/api/mikrotik/payment-access/rollback', canalb: '/api/mikrotik/canal-b/remove' }[que];
    if (!ruta) return console.log("Use ROYOTA_REVERTIR('etapa5' | 'pago' | 'canalb')");
    if (confirm('¿Revertir ' + que + ' en el router?')) console.log((await api('POST', ruta)).d);
  };
  async function diagnostico() {
    const t = await api('POST', '/api/mikrotik/audit-trigger');
    if (t.s !== 200) PARA('no se pudo pedir el diagnóstico (' + t.s + ')');
    console.log('Esperando diagnóstico del router…');
    for (let i = 0; i < 30; i++) {
      await dormir(10000);
      const r = await api('GET', '/api/mikrotik/audit-report');
      if (r.d && r.d.done && r.d.report && r.d.id === t.d.id) { // solo el informe de ESTA solicitud
        if (!('SYNC_POL_POLICY' in r.d.report) || !('SYNC_POL_COMPLETA' in r.d.report)) PARA('el informe tiene ' + Object.keys(r.d.report).length + ' indicadores y le faltan los de permisos: lo generó una versión anterior del servidor');
        console.log('Informe de esta solicitud (' + String(r.d.id).slice(0, 6) + '), ' + Object.keys(r.d.report).length + ' indicadores');
        return r.d.report;
      }
    }
    PARA('el router no entregó el diagnóstico (Cloud SYNC sin respuesta)');
  }
  const ver = (rep, ks) => console.log(ks.map((k) => k + '=' + rep[k]).join('  '));
  async function esperar(consulta, cumple) {
    for (let i = 0; i < 36; i++) { const v = await consulta(); if (cumple(v)) return v; await dormir(10000); }
    return null;
  }
  const estado = async () => { const e = await api('GET', '/api/mikrotik/instalacion/estado'); if (e.s !== 200) PARA('estado de instalación ' + e.s); return e.d; };
  const interruptor = (e, n) => { if (!e.interruptores[n]) PARA('falta ' + n + '=true en Render; no se cambió nada'); };
  const si = (msg) => { if (!confirm(msg)) PARA('cancelado por usted; no se cambió nada en este paso'); };

  async function instalarCanalB(rep) {
    interruptor(await estado(), 'ENABLE_CANALB_INSTALL');
    const st = await api('GET', '/api/mikrotik/canal-b/status');
    if (st.d && st.d.armed) PARA('ya hay una orden de Canal B en curso');
    const inseguro = rep.SYNC_TLS_INSEGURO !== 0;
    if (inseguro) si('RIESGO TEMPORAL: el SYNC actual no valida certificados; el secreto del Canal B viajará así una vez.\nSe reemplazará después de la migración TLS.\n\n¿ACEPTA?');
    si((inseguro ? 'Instalar' : 'Reemplazar el secreto e instalar') + ' el Canal B. Se descargará el archivo canal-b.secreto.\n\n¿Continuar?');
    const secreto = Array.from(crypto.getRandomValues(new Uint8Array(32)), (x) => x.toString(16).padStart(2, '0')).join('');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([secreto + '\n'], { type: 'text/plain' }));
    a.download = 'canal-b.secreto'; a.click();
    const arm = await api('POST', '/api/mikrotik/canal-b/arm', { secret: secreto, acepto_riesgo_tls: inseguro });
    if (arm.s !== 200) PARA('el servidor rechazó armar (' + arm.s + ' ' + JSON.stringify(arm.d) + ')');
    const fin = await esperar(async () => (await api('GET', '/api/mikrotik/canal-b/status')).d, (s) => s && ['ok', 'failed'].includes(s.state));
    console.log('Confirmación del router: ' + (fin ? fin.state : 'no llegó'));
    const r2 = await diagnostico(); // lectura independiente, haya llegado o no la confirmación
    ver(r2, ['CB_INSTALADO', 'CB_SCHED_ACTIVO', 'CB_RESPALDO_OK', 'CB_TOKEN_COINCIDE']);
    if (!fin || fin.state !== 'ok' || !listo(r2)) PARA('no está confirmado el Canal B (si fue un reemplazo, el secreto anterior puede seguir vigente)');
    if (!inseguro) localStorage.setItem('royota_cb_tls', '1');
    return r2;
  }
  const listo = (r) => r.CB_INSTALADO === 1 && r.CB_RESPALDO_OK === 1 && r.CB_TOKEN_COINCIDE === 1;

  async function habilitarCanalB() {
    si('Canal B instalado y verificado.\n\n¿HABILITARLO?');
    const h = await api('POST', '/api/mikrotik/canal-b/enable');
    if (h.s !== 200) PARA('no se pudo armar la habilitación (' + h.s + ')');
    await esperar(async () => (await api('GET', '/api/mikrotik/canal-b/status')).d, (s) => s && ['enabled', 'failed'].includes(s.state));
    const r = await diagnostico();
    if (r.CB_SCHED_ACTIVO !== 1) PARA('el Canal B no figura habilitado');
    console.log('✔ Canal B habilitado.');
    return r;
  }

  // ── Comprobación inicial ──
  const e = await estado();
  console.log('Interruptores:', JSON.stringify(e.interruptores));
  if (!('ENABLE_TLS_MIGRATION' in e.interruptores)) PARA('Render NO está ejecutando la versión d200577; no se cambió nada');
  console.log('Servidor: versión nueva confirmada');
  const faltan = Object.keys(e.interruptores).filter((k) => !e.interruptores[k]);
  if (faltan.length) console.log('Aún apagados en Render: ' + faltan.join(', '));
  const w = await api('GET', '/api/whatsapp/status');
  console.log('WhatsApp:', w.s, JSON.stringify(w.d && (w.d.connected ?? w.d.status ?? w.d.state)));
  const pw = await (await fetch(B + '/api/payments/wompi/config')).json();
  console.log('Wompi: enabled=' + pw.enabled + ' modo=' + pw.mode);
  let rep = await diagnostico();
  ver(rep, ['SYNC_SCHED', 'SYNC_POL_FTP', 'SYNC_POL_WRITE', 'SYNC_POL_TEST', 'SYNC_POL_POLICY', 'SYNC_POL_COMPLETA', 'SYNC_TLS_INSEGURO', 'SYNC_TOKEN_EN_URL', 'TLS_PORTAL_OK']);
  ver(rep, ['CB_INSTALADO', 'CB_SCHED_ACTIVO', 'CB_ESTADO', 'NTP_ACTIVO', 'NTP_SINCRONIZADO', 'E5_COMPLETA', 'E5_SCORE', 'PAGO_FILTRO', 'FICHAS_TOTAL', 'SESIONES_FICHA']);
  if (rep.SYNC_SCHED !== 1 || rep.SYNC_POL_WRITE !== 1 || rep.SYNC_POL_TEST !== 1 || rep.SYNC_POL_FTP !== 1 || rep.SYNC_POL_POLICY !== 1) PARA('al script SYNC le faltan permisos para instalar por vía remota; no se cambió nada');
  if (rep.TLS_PORTAL_OK !== 1) PARA('el router no valida el certificado de royota.dctelematica.com; no se cambió nada');

  // ── Paso 1: Canal B ──
  if (rep.CB_INSTALADO !== 1) rep = await instalarCanalB(rep);
  if (!listo(rep)) PARA('Canal B incompleto');
  if (rep.CB_SCHED_ACTIVO !== 1) rep = await habilitarCanalB();
  // El canal recién instalado ya trae estado 3 con id 0: la prueba exige una orden REAL (id > 0) completada.
  console.log('Canal B: última orden ejecutada=' + rep.CB_ULTIMO_ID + ' estado=' + rep.CB_ESTADO);
  if (!(rep.CB_ULTIMO_ID > 0) || rep.CB_ESTADO !== 3) PARA('PASO 1 LISTO. Falta la prueba independiente: avise a Claude para publicar la orden firmada "informar", espere 15 min y vuelva a pegar esto');
  console.log('✔ Paso 1: Canal B verificado de forma independiente.');

  // ── Paso 2: Etapa 5 (hotspot, reconexión, vencimientos, NTP) ──
  if (rep.E5_COMPLETA !== 1) {
    if (rep.SYNC_POL_COMPLETA !== 1) PARA('la Etapa 5 requiere permisos completos en el script SYNC; no se cambió nada');
    interruptor(await estado(), 'ENABLE_ETAPA5_INSTALL');
    si('PASO 2: correcciones de hotspot, reconexión, vencimientos y reloj (NTP).\n\n¿Aplicar?');
    const a = await api('POST', '/api/mikrotik/etapa5/arm'); if (a.s !== 200) PARA('no se pudo armar la Etapa 5');
    await esperar(async () => (await api('GET', '/api/mikrotik/etapa5/status')).d, (s) => s && ['ok', 'failed'].includes(s.state));
    rep = await diagnostico();
    ver(rep, ['E5_COMPLETA', 'E5_SCORE', 'ETAPA5_UNDO', 'NTP_ACTIVO', 'NTP_SINCRONIZADO']);
    if (rep.E5_COMPLETA !== 1) PARA('Etapa 5 no confirmada. Reversión disponible: ROYOTA_REVERTIR("etapa5")');
  }
  console.log('✔ Paso 2: Etapa 5 aplicada.');

  // ── Paso 3: migración TLS ──
  if (rep.SYNC_TLS_INSEGURO !== 0 || rep.SYNC_TOKEN_EN_URL !== 0) {
    if (rep.NTP_SINCRONIZADO !== 1) PARA('NTP aún no está sincronizado; espere 5 min y vuelva a pegar esto');
    interruptor(await estado(), 'ENABLE_TLS_MIGRATION');
    si('PASO 3: el SYNC pasará a validar certificados. Si no se confirma, el router restaura solo el anterior en 3 min.\n\n¿Migrar?');
    const a = await api('POST', '/api/mikrotik/sync/tls/arm'); if (a.s !== 200) PARA('no se pudo armar la migración');
    const fin = await esperar(async () => (await api('GET', '/api/mikrotik/sync/tls/status')).d, (s) => s && ['ok', 'failed', 'unconfirmed'].includes(s.state));
    console.log('Migración: ' + (fin ? fin.state : 'sin respuesta'));
    await dormir(200000 * (fin && fin.state === 'ok' ? 0 : 1)); // sin confirmación: dar tiempo al vigilante antes de leer
    rep = await diagnostico();
    ver(rep, ['SYNC_TLS_INSEGURO', 'SYNC_TOKEN_EN_URL', 'SYNC_SCHED', 'CB_RESPALDO_OK']);
    if (rep.SYNC_TLS_INSEGURO !== 0) PARA('la migración no quedó aplicada; el SYNC anterior sigue funcionando');
  }
  console.log('✔ Paso 3: SYNC con TLS validado.');

  // ── Paso 4: reemplazar el secreto del Canal B ──
  if (!localStorage.getItem('royota_cb_tls')) {
    rep = await instalarCanalB(rep);
    if (rep.CB_SCHED_ACTIVO !== 1) rep = await habilitarCanalB();
    PARA('PASO 4 LISTO (secreto reemplazado). Avise a Claude para firmar una orden "refrescar-respaldo" con el secreto nuevo');
  }
  console.log('✔ Paso 4: secreto del Canal B reemplazado.');
  // La orden 'refrescar-respaldo' firmada con el secreto nuevo debe estar ejecutada antes del paso 5.
  const ORDEN_RESPALDO = 1796666746;
  console.log('Orden refrescar-respaldo: última ejecutada=' + rep.CB_ULTIMO_ID + ' estado=' + rep.CB_ESTADO + ' CB_RESPALDO_OK=' + rep.CB_RESPALDO_OK);
  if (!(rep.CB_ULTIMO_ID >= ORDEN_RESPALDO && rep.CB_ESTADO === 3 && rep.CB_RESPALDO_OK === 1)) PARA('la orden ' + ORDEN_RESPALDO + ' aún no figura completada; el paso 5 no se inicia. Espere 10 min y pegue una sola vez más');
  console.log('✔ Nuevo secreto verificado por el Canal B.');

  // ── Paso 5: acceso de pago y cortesía ──
  if (rep.PAGO_FILTRO !== 1) {
    if (rep.FASTTRACK_ACTIVO !== 0 || rep.IPV6_BRIDGE !== 0 || !(rep.WG_PORTAL >= 2)) PARA('no se cumplen las condiciones del filtro de pago');
    interruptor(await estado(), 'ENABLE_PAYMENT_ACCESS_INSTALL');
    si('PASO 5: instalar el filtro de cortesía/pago (cambia lo que puede navegar quien aún no paga).\n\n¿Instalar?');
    const a = await api('POST', '/api/mikrotik/payment-access/arm'); if (a.s !== 200) PARA('no se pudo armar');
    const fin = await esperar(async () => (await estado()).pagoWifi, (s) => s && (s.ready || ['fasttrack', 'ipv6'].includes(s.state)));
    rep = await diagnostico();
    if (!fin || !fin.ready || rep.PAGO_FILTRO !== 1) PARA('filtro no confirmado. Reversión: ROYOTA_REVERTIR("pago")');
  }
  console.log('✔ TODO APLICADO. Apague los interruptores ENABLE_*_INSTALL y ENABLE_TLS_MIGRATION en Render. Falta probar con un teléfono real.');
})().catch((e) => console.error(e.message));
