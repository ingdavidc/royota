# Estado del router: instalado físicamente vs. verificado solo en laboratorio (6 dic 2026, 12:35 COL)
Evidencia de "instalado": pulso real del router (RouterOS 7.25.1, "Enlace Nube Activo", último pulso hace segundos) y datos de producción. No se leyó la configuración interna del router (restricción: no tocarlo). Para confirmar contenido exacto usar el diagnóstico seguro de solo lectura del panel o Winbox.

| Función | Instalada en el router real | Laboratorio (CHR 7.25.1) | Pendiente |
|---|---|---|---|
| Cloud SYNC (script + scheduler 5 s, ACK) | SÍ, operando (pulso, cola vacía) | SÍ | — |
| Optimización SYNC/cuota Firebase | Es del servidor (publicado hoy); el router no cambió | SÍ (24 h simulado) | observar 24 h |
| Vinculación al primer dispositivo; tiempo continuo; vencimiento y medianoche; fichas nunca usadas conservadas | Se instalan por SYNC con los perfiles (operando desde antes; hay fichas activas/vencidas en producción) — contenido exacto NO releído | SÍ, 8/8 con el generador actual | confirmar versión del script en el router (diagnóstico de solo lectura) |
| Reconexión automática del teléfono (MAC-cookie, 1 día) | Configuración del hotspot; NO verificada físicamente | solo la parte de MAC | prueba física con un teléfono |
| Cortesía 3 min, 2/día, solo para pagar | **NO operativa hoy**: `GET /api/vouchers/trial/access` responde `ready:false, state:pending` (6 dic 13:40 COL). La verificación del router está apagada (`ENABLE_PAYMENT_ACCESS_PROBE`) y el filtro/perfil de pago (`royota-checkout`) no está confirmado en el router; instalarlo exige cambios de firewall (`ENABLE_ROUTER_INFRA_CHANGES`) | Servidor SÍ 5/5; CHR parcial | Decisión del propietario: instalar el filtro de acceso de pago por la vía controlada, o permitir dominios de Wompi en el hotspot. Mientras tanto, sin datos móviles el cliente compra en caseta |
| Canal B de recuperación | NO instalado | SÍ 48/48 | Etapas 1–3 de `PROCEDIMIENTO_FINAL_CANAL_B_Y_ROTACION.md` |
| Rotación de token SYNC | NO ejecutada | servidor SÍ 3/3 | Etapa 4 |

## Diagnóstico de solo lectura del panel (mecanismo existente)
Informe numérico (sin scripts, IP, MAC ni logs): fichas totales/con uso/sin uso, sesiones, cookies, programadores `exp-`, estado del scheduler de SYNC y de medianoche, cookie MAC del hotspot, zona horaria, NTP y, por perfil (P1..P8): existe, cookie MAC, keepalive, `on-login` presente, un dispositivo, fichas. NO devuelve la versión ni el texto de los scripts. Verificado el código del informe: solo comandos `find`/`get`; un único `fetch` POST del propio informe. Se dispara con `POST /api/mikrotik/audit-trigger` (superadmin) y se lee con `GET /api/mikrotik/audit-report`; el router lo ejecuta en su siguiente ciclo de SYNC (vence a los 2 min).
