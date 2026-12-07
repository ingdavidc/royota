# Intervención definitiva por etapas (NO ejecutada: cada etapa requiere autorización específica)

Reglas fijas: no se borran fichas, ventas, sesiones ni inventario. No se tocan DHCP, rutas, NAT general, interfaces, proveedor ni puntos de acceso. Todo gratuito (Render Free, Firebase Spark, GitHub Pages). Un cambio a la vez; no se pasa a la siguiente etapa sin confirmar la anterior.
Documento público: sin credenciales, tokens, códigos de fichas ni datos de clientes.

## 0. ACTUALIZACIÓN (rama candidata final) — lo que cambia respecto a lo de abajo

**Orden real de las etapas: 1 → 3 → 2 → 5 → 4 → 6 → 7.** La 3 (publicar el backend, todo apagado) va ANTES que la 2 porque el Canal B ahora se instala por Cloud SYNC y esa función solo existe en el backend nuevo. La 5 va antes que la 4 si el diagnóstico muestra `WG_PORTAL < 2` (el filtro de pago exige el portal en el Walled Garden). Las secciones A–E conservan su contenido; donde choquen con esta sección, manda esta.

**Asistente local** (`scripts/asistente/`): `preflight` (solo lectura), `etapa <n>` (simulación), `etapa <n> --ejecutar` (confirmación escrita, verificación independiente, se detiene ante cualquier duda), `revertir`, `firmar`. Desarmado por defecto, sin credenciales incorporadas. Probado con un servidor simulado (`scripts/test-asistente.cjs`, 18 comprobaciones).

**Canal B v2 (sin Winbox).** `POST /api/mikrotik/canal-b/arm` (superadmin, exige `ENABLE_CANALB_INSTALL=true`) entrega por SYNC un instalador que deja el Canal B DESHABILITADO, relee todo y confirma `ok`; luego `/canal-b/enable`. El secreto se genera en el PC del propietario, solo está en memoria de Render hasta la confirmación y no se escribe en disco ni en Firestore. Si el SYNC del router aún no valida TLS, el backend rechaza armarlo salvo `acepto_riesgo_tls=true` (el secreto viajaría sin certificado validado; riesgo acotado: las acciones son de bajo daño y el secreto se puede rotar).
- Independiente de Render y Firebase: la orden se lee de GitHub Pages (`royota.dctelematica.com/recovery/cmd.rsc`, Cloudflare + DNS). Render solo interviene al instalar y en un ACK opcional por orden.
- Autentica: `sha512(secreto|id|acc|arg|secreto)`; el router nunca importa ni evalúa lo descargado.
- Registro persistente por orden (`royota-canal-b-id` = `id|estado|intentos`): `pendiente → ejecutando → completada | fallida`. Repetición (id menor, o igual ya completada) se ignora; una orden `fallida` o `ejecutando` (apagón a mitad) se reintenta con el MISMO id hasta 3 veces; una orden nueva (id mayor) siempre se acepta. La reinstalación conserva el registro.
- Acciones (lista cerrada): `informar`, `reparar-sync`, `reiniciar-script-sync`, `refrescar-respaldo`, `revertir-etapa5`, `revertir-pago`, `fijar-token`. Las reversiones solo ejecutan scripts LOCALES ya guardados por ROYOTA (`royota-etapa5-undo`, `royota-pago-undo`); ninguna acción ejecuta texto descargado.
- Respaldo del canal A con TODO lo necesario para restaurarlo: código sin token (`@@TOKEN@@`), política y `dont-require-permissions`, intervalo/inicio/evento/política del programador. El token vigente vive en `royota-canal-b-token`; `fijar-token` lo cambia en el script A, en el respaldo y en las copias de la migración TLS (`sync-cloud-vouchers-backup`), así ningún respaldo depende de un token revocado.
- Sobrevive al reinicio del router (probado: scripts, token, registro y programador persisten; una orden completada no se repite tras reiniciar).
- Confirmación independiente: el diagnóstico lee `CB_INSTALADO`, `CB_SCHED_ACTIVO`, `CB_ESTADO` (1 pendiente, 2 ejecutando, 3 completada, 4 fallida), `CB_ULTIMO_ID`, `CB_RESPALDO_OK`, `CB_TOKEN_COINCIDE`.

**Etapa 5 más segura.** La reversión se guarda ANTES de cambiar nada (una aplicación parcial siempre se puede revertir). Además de poner el `on-login` donde falta, ahora reemplaza cualquier `on-login` de un perfil de ficha que NO sea el canónico (también los de 1 hora), guardando el anterior para la reversión exacta. Distingue "no aplicada" de "aplicada con ACK perdido" con el diagnóstico (`E5_SCORE` 0–6, `E5_COMPLETA`, `ETAPA5_UNDO`): completa+reversión ⇒ aplicada, no se repite; nada cambió ⇒ se puede repetir; parcial ⇒ el asistente se detiene y el propietario decide repetir (idempotente) o revertir.

**Diagnóstico ampliado a 99 indicadores (solo lectura, solo números).** Resuelve `FICHAS_CON_USO=0` con sesiones activas: en RouterOS el `uptime` de una ficha solo se suma al CERRAR la sesión, así que con sesiones en curso y ninguna cerrada da 0 (no es un error). Nuevos: `FICHAS_CON_USO_NUM`, `FICHAS_CON_BYTES`, `FICHAS_CON_ACT`, `SESIONES_FICHA/CORTESIA/SIN_USUARIO`, `P1..P6_ON_LOGIN_OK`.

**Acceso de pago: riesgos acotados (no eliminados).** Nuevo: límite de consultas DNS por usuario de cortesía hacia el router (30/s, ráfaga 15; TCP/53 bloqueado) para reducir túneles por DNS, tope de 100 conexiones simultáneas por usuario, y tope global de aperturas de cortesía (12 por 10 min y 150 por día, configurables con `COURTESY_BURST_MAX`/`COURTESY_DAILY_MAX`) contra la rotación de MAC. Siguen siendo posibles, con alcance limitado a 3 minutos, 2 Mbps y 30 MB por apertura: (1) suplantar el nombre TLS (SNI) hacia una IP ajena, (2) un túnel DNS lento, (3) más ventanas rotando la MAC hasta el tope global. Ninguno da navegación normal.

**Portal sin internet.** `scripts/test-portal-dependencias.cjs` demuestra que el portal solo carga de `royota.dctelematica.com` y `royota-bot.onrender.com`, no usa Firestore directo, tiene planes y precios de respaldo locales y usa las rutas de orden/estado/recuperación del backend; por eso retirar los comodines del Walled Garden no lo rompe.

**Rotación del token de SYNC con Canal B.** 1) Render: añadir `MIKROTIK_SYNC_TOKEN_NEXT` (el servidor acepta ambos). 2) Firmar `fijar-token` con el token nuevo (`royota-asistente firmar fijar-token --arg <token>`) y publicar. 3) Comprobar `CB_TOKEN_COINCIDE=1` y pulso/ACK con el token nuevo. 4) Render: `MIKROTIK_SYNC_TOKEN` = nuevo y borrar `..._NEXT`. 5) Firmar `refrescar-respaldo`. La recuperación sigue funcionando después de revocar el viejo.

## A. Qué dice el informe real del router (significado y acción)
Fotografía de la tarde: 463 fichas sin uso, 3 sesiones, 4 cookies, 9 592 ciclos de SYNC.

| Indicador | Valor | Significado | Acción |
|---|---|---|---|
| `NTP_ACTIVO` | 0 | El reloj del router no se sincroniza. Los vencimientos, la medianoche y el TLS dependen de la hora. | **Etapa 5**: activar NTP (zona Bogotá ya correcta). Reversible. |
| `HOTSPOT_MAC_COOKIE` | 0 | El hotspot no acepta la cookie de dispositivo: al reconectar, el cliente debe volver a escribir la ficha (hay 4 cookies guardadas que no se usan). | **Etapa 5**: añadir `mac-cookie` a `login-by` de `hsprof-royota`. |
| `P3…P6_ON_LOGIN` | 0 | Los perfiles de **5 Horas y 1 Día** (básico/premium: 268 fichas) no tienen el script de primer uso: **no fijan vencimiento absoluto ni vinculan la ficha al primer dispositivo**. Los de 1 Hora sí (188 fichas). | **Etapa 5**: instalar el on-login solo donde falta. No se toca el que ya existe ni la velocidad. |
| `EXP_PROGRAMADORES=2` vs `SESIONES=3` | — | Una de las 3 sesiones no tiene programador de vencimiento (consistente con perfiles sin on-login). | Se corrige con lo anterior; las sesiones activas no se tocan. |
| `RESET_WA_SIN_FILTRO` | 1 | El evento de medianoche instalado es el **antiguo** (menciona `WA-`); el vigente conserva las fichas sin uso. | **Etapa 5**: reemplazar por el seguro, guardando copia del antiguo. |
| `SYNC_TLS_INSEGURO` | 1 | El script de SYNC no valida el certificado: quien se interponga podría inyectar órdenes (el script importa lo que recibe). | **Etapa 6**. |
| `SYNC_TOKEN_EN_URL` | 1 | El token viaja en la URL (queda en registros). | **Etapa 6** (pasa a cabecera; luego rotar). |
| `SYNC_IMPORTA_SCRIPT` | 1 | Diseño de Cloud SYNC (importa el `.rsc`). Es lo que permite administrar a 50 km; su riesgo se reduce con TLS validado + token en cabecera. | Sin cambio; mitigado en Etapa 6. |
| `ROLLBACK_SCRIPT=1`, `ROLLBACK_GUARD=0` | — | Existe el script antiguo de reversión, pero no hay guardia armada. Es correcto: **no se usa** (reversiones antiguas prohibidas). | Ninguna. |
| `P*_KEEPALIVE_2M` | 0 | **Falso negativo del diagnóstico**: comprobado en RouterOS 7.25.1 que compara el tiempo con `2m` y da 0 aunque el valor sea 2m. | Indicador corregido (compara texto). No hay nada que arreglar por esto. |
| `P*_UN_DISPOSITIVO` | 1 | Todos los perfiles permiten 1 dispositivo por ficha. Correcto. | — |
| `ZONA_BOGOTA` | 1 | Correcto. | — |
| `PAYPOOL_SIN_USO=6`, `P8_FICHAS=6` (`royota-pay`) | — | Seis pases de cortesía **antiguos** (v1) sin usar, perfil heredado. La cortesía nueva crea el pase al momento con otro perfil. | No se borran. Decidir después (no bloquea nada). |
| `ERRORES_LOG=38` | — | Cantidad de entradas de error en el registro del router (no dice cuáles). | Revisar en Winbox (Log, filtro `error`) antes de la Etapa 1; si son del ciclo de SYNC por TLS, se resuelve en Etapa 6. |
| `FICHAS_CON_USO=0` con `SESIONES=3` | — | Inconsistente a simple vista: la comparación `uptime>0s` puede tener el mismo problema de tipos que `keepalive`. **No confirmado.** | Lectura puntual antes de la Etapa 5 (Winbox: IP → Hotspot → Users, ordenar por Uptime). No bloquea. |

Buen momento: ninguna ficha de 5 Horas/1 Día está en uso, así que corregir sus perfiles no afecta a nadie.

### Indicadores nuevos (solo lectura, en el mismo diagnóstico)
`SYNC_POL_FTP/WRITE/TEST` (permisos reales del script de SYNC), `WG_AMPLIOS` (comodines amplios en el Walled Garden), `WG_PORTAL` (portal permitido sin cortesía), `PAGO_FILTRO`, `ETAPA5_UNDO`, `NTP_SINCRONIZADO`, `IPV6_BRIDGE`, `FASTTRACK_ACTIVO`. Probados en el router de laboratorio (`scripts/test-diagnostico-chr.cjs`).

## B. Política del script SYNC y permiso `ftp` (punto 3)
- En laboratorio, un script de SYNC creado por la API necesitó `ftp` para escribir su archivo temporal; el de producción lleva **9 592 ejecuciones** importando lotes, lo que demuestra que escribe sin problema con su política actual.
- Nada de lo nuevo exige `ftp`: el filtro usa firewall (`write`) y confirma con `fetch … output=none` (`test`); la Etapa 5 usa `read,write,test`.
- La lectura definitiva se hace con el diagnóstico ampliado (`SYNC_POL_*`) en la Etapa 3. Criterio: `WRITE=1` y `TEST=1` (si no, no se continúa).

## C. Integración y pruebas del código
Rama `etapas-instalacion` (sobre `afdec35`): filtro de pago + Etapa 5 + diagnóstico ampliado. Rollback del código: rama `rollback-b35ab83` (versión operativa actual).
Pruebas: `test-acceso-pago-chr`, `test-acceso-pago-sync-chr`, `test-cortesia-antiabuso` (ya en verde), `test-etapa5-chr` (aplicar, idempotencia, configuración ajena intacta, reversión exacta) y `test-diagnostico-chr`.

## D. Preguntas de seguridad (puntos 5, 6 y 7)
**5. Sin bloqueo circular.** El portal (`royota.dctelematica.com`) y el backend (`royota-bot.onrender.com`) están en el Walled Garden, por lo que se abren **sin** cortesía; ahí se crea la orden. La cortesía solo abre Wompi y bancos. Puerta de control: el filtro no se instala si `WG_PORTAL < 2`; la Etapa 5 garantiza esas entradas.

**6. ¿Los 45 destinos permiten navegar?** No como servicio general:
| Vector | Resultado |
|---|---|
| Servicios compartidos (CDN, nubes) | La lista no incluye nubes ni CDN genéricas (ni `*.amazonaws`, `*.cloudfront`, `*.googleapis`, `*.onrender.com`…). Solo dominios de Wompi, 3-D Secure, PSE/ACH y bancos. |
| QUIC/HTTP3 (UDP 443), otros puertos, HTTP 80, ICMP | Se descartan (solo TCP 443 con nombre permitido). Probado en laboratorio. |
| IPv6 | El filtro es IPv4; por eso el router verifica que no haya IPv6 global en el puente y, si lo hay, `ready` pasa a `ipv6` y **no se concede cortesía**. Indicador previo: `IPV6_BRIDGE`. |
| FastTrack | Saltaría el filtro: se verifica y bloquea (`fasttrack`). Indicador previo: `FASTTRACK_ACTIVO`. |
| Redirecciones | Una redirección a un dominio fuera de la lista no abre (cada conexión se evalúa por nombre). |
| Suplantar el nombre (SNI) hacia una IP cualquiera | Posible técnicamente (túnel en 443 con nombre falso); acotado por 2 Mbps, 3 min, 30 MB y 2 intentos/día. Riesgo residual aceptado. |
| DNS (túnel por el DNS del router) | Posible y lento; mismas cotas. Residual. |
| ECH / DNS privado | Si el teléfono oculta el nombre, no pasa (se paga en caseta). No abre más, abre menos. |

**Límites reales del control por MAC.** El hotspot identifica al equipo por su MAC y el límite de 2 intentos al día es **por MAC**. Android e iPhone modernos usan MAC privada: normalmente estable por red (sirve), pero si el usuario la cambia/rota, o la suplanta, **obtiene otra cortesía**. Efecto: más ventanas de 3 min solo para Wompi/bancos (sin navegación general). Controles complementarios: límite de peticiones por IP/MAC (20 cada 5 min), rechazo de órdenes ajenas o de otro día, y ficha vinculada al primer dispositivo. Quien conozca la MAC de otro puede agotarle sus 2 intentos (negación), sin ganar acceso extra.

**7. Recuperar la ficha sin datos móviles después de vencer la cortesía.** El portal y el backend siguen abiertos sin cortesía, y el estado del pago (`Consultar mi pago`) devuelve la misma ficha aunque la cortesía haya vencido (probado: pago aprobado después del vencimiento → 1 ficha, 1 venta, consulta por portal). El cliente la escribe en el inicio de sesión del hotspot. WhatsApp requiere datos móviles o conexión propia: es un respaldo, no el camino principal.

## E. Etapas (cada una con confirmación, parada y reversión)
Ventana de baja afluencia, propietario conectado, panel abierto (pulso del router visible). Criterios de parada generales: pulso del router ausente > 3 min, ACK fallando, errores 401/403 de SYNC, errores en compras.

### Etapa 1 — Respaldo y estabilidad (solo lectura)
1. Winbox: `/export` (archivo `.rsc`) y copia del script `sync-cloud-vouchers`; guardar fuera del repo.
2. Panel: router en línea, pulso reciente, cola vacía, sin compras pendientes; diagnóstico actual (ya hecho) y revisar el Log por los 38 errores.
3. Respaldo de Firestore con la herramienta existente (sin repetir si el de hoy está completo).
- **Confirmación:** archivos guardados y panel estable 10 min. **Parada:** cualquier anomalía. **Reversión:** no aplica (sin cambios).

### Etapa 2 — Canal B (red de seguridad)
Seguir `PROCEDIMIENTO_FINAL_CANAL_B_Y_ROTACION.md` (rama `documentacion`), etapas 1 a 3 de ese documento: instalar deshabilitado, probar, habilitar. Solo scripts y un scheduler `royota-canal-b*`.
- **Confirmación:** `royota-canal-b` habilitado, orden `informar` ejecutada, Canal A intacto. **Parada:** Canal A cambia. **Reversión:** `/system scheduler remove [find name=royota-canal-b]` y `/system script remove [find name~"^royota-canal-b"]`.

### Etapa 3 — Publicar el backend (sin activar nada en el router)
1. Fusionar `etapas-instalacion` a `main` solo con avance rápido (`git push --dry-run` primero). Render despliega con las banderas **apagadas** (`ENABLE_PAYMENT_ACCESS_INSTALL`, `ENABLE_ETAPA5_INSTALL`, `ENABLE_PAYMENT_ACCESS_PROBE` sin definir).
2. Verificar salud, pulso del router, ACK de lotes y una consulta de portal.
3. Ejecutar el diagnóstico ampliado (consola de superadmin: `audit-trigger` y `audit-report`). **Puertas:** `SYNC_POL_WRITE=1`, `SYNC_POL_TEST=1`; anotar `FASTTRACK_ACTIVO`, `IPV6_BRIDGE`, `WG_PORTAL`, `NTP_SINCRONIZADO`.
- **Parada:** error de despliegue, pulso ausente o una puerta en 0. **Reversión:** en Render, redesplegar el commit anterior (`rollback-b35ab83` = `b35ab83`); sin cambios en el router.

### Etapa 4 — Filtro de pago
Puertas previas: `FASTTRACK_ACTIVO=0`, `IPV6_BRIDGE=0`, `WG_PORTAL≥2`. Si `WG_PORTAL<2`, hacer antes la Etapa 5.
1. Render: `ENABLE_PAYMENT_ACCESS_INSTALL=true` (reinicio breve). Esperar pulso normal.
2. Superadmin: `POST /api/mikrotik/payment-access/arm`. Esperar 1–2 ciclos de SYNC.
3. Confirmar `GET /api/vouchers/trial/access` → `ready:true`; en el router, 6 reglas de filtro y 47 de mangle con comentario `ROYOTA checkout…`; diagnóstico: `PAGO_FILTRO=1`.
4. Render: `ENABLE_PAYMENT_ACCESS_PROBE=true` (refresco ≤ 3 min).
5. Prueba física con Android e iPhone sin datos móviles: portal → orden → cortesía → Wompi; comprobar que YouTube/redes no abren. Pago de prueba real solo con autorización aparte.
- **Parada:** `ready` no llega a true en 5 min, pulso ausente, o cualquier cliente con ficha normal sin internet. **Reversión:** `POST /api/mikrotik/payment-access/rollback` (el router elimina solo objetos ROYOTA y confirma `removed`); inmediata sin router: quitar `ENABLE_PAYMENT_ACCESS_INSTALL`.

### Etapa 5 — Hotspot, perfiles, reconexión, vencimientos, reloj
Puerta previa: lectura puntual de uso de fichas (ver tabla). Perfiles afectados: solo los que no tienen on-login (hoy 5 Horas y 1 Día, básico y premium).
1. Render: `ENABLE_ETAPA5_INSTALL=true`. Superadmin: `POST /api/mikrotik/etapa5/arm`; seguir `GET /api/mikrotik/etapa5/status` → `state:"ok"` (el router confirma solo tras releer cada punto).
2. Qué cambia: NTP activo; `mac-cookie` en `hsprof-royota`; on-login en perfiles que no lo tenían; evento de medianoche seguro (copia del antiguo en `royota-etapa5-legacy-reset`); retira del Walled Garden los comodines amplios (`*onrender.com*`, `*.googleapis.com`, `*.gstatic.com`, `*.firebaseapp.com`, `*.firebaseio.com`, `*firestore.googleapis.com*`) y asegura el portal.
3. Verificar: diagnóstico → `NTP_ACTIVO=1`, `HOTSPOT_MAC_COOKIE=1`, `P3…P6_ON_LOGIN=1`, `RESET_WA_SIN_FILTRO=0`, `WG_AMPLIOS=0`, `WG_PORTAL≥2`; activar una ficha de prueba de 5 Horas y confirmar programador `exp-` y vinculación al dispositivo.
- **Parada:** `state:"failed"`, el portal deja de abrir sin cortesía, o una sesión existente cae. **Reversión específica:** `POST /api/mikrotik/etapa5/undo` (el router ejecuta `royota-etapa5-undo`: restaura NTP, `login-by`, on-login vacío, evento de medianoche y entradas del Walled Garden retiradas; fichas, ventas y sesiones no se tocan). Después quitar `ENABLE_ETAPA5_INSTALL`.

### Etapa 6 — TLS y rotación de credenciales
Requiere NTP sincronizado (Etapa 5) y Canal B habilitado (Etapa 2).
1. Migrar el script de SYNC a TLS validado y token en cabecera con la migración segura del panel (`migration-preview`, con confirmación y recuperación automática).
2. Confirmar: diagnóstico `SYNC_TLS_INSEGURO=0`, `SYNC_TOKEN_EN_URL=0`; pulso y ACK estables ≥ 15 min.
3. Rotar el token y luego el resto de credenciales según `PROCEDIMIENTO_FINAL_CANAL_B_Y_ROTACION.md` (etapas 4 y 5) y `ROTACION_CREDENCIALES.md`, una por una.
- **Parada:** pulso ausente, 401/403. **Reversión:** Canal B `reparar-sync` / `reiniciar-script-sync` (restaura el respaldo) o Winbox con la copia de la Etapa 1.

### Etapa 7 — Comprobaciones finales
Diagnóstico completo: valores esperados — `NTP_ACTIVO=1`, `HOTSPOT_MAC_COOKIE=1`, `P3…P6_ON_LOGIN=1`, `SYNC_TLS_INSEGURO=0`, `SYNC_TOKEN_EN_URL=0`, `RESET_WA_SIN_FILTRO=0`, `WG_AMPLIOS=0`, `WG_PORTAL≥2`, `PAGO_FILTRO=1`. Fichas 463 (sin cambios), sesiones activas sin caídas. Prueba física final con Android e iPhone. Actualizar documentación y dejar la limpieza de lotes antiguos para después del 7 de diciembre, 12:27 p. m. (COL) y solo con autorización.

## Anexo — Permisos del script de SYNC para la Etapa 5
RouterOS solo deja editar el programador `reset-midnight-royota` a un script cuya política incluya TODAS las del programador (normalmente `ftp,reboot,read,write,policy,test,password,sniff,sensitive,romon`).
Hallado en laboratorio: con una política reducida la Etapa 5 **se detiene sin cambiar nada** y confirma `failed` (comprobación previa añadida; no deja restos ni reversión huérfana).
Antes de la Etapa 5 compare `/system script print detail where name=sync-cloud-vouchers` con `/system scheduler print detail where name=reset-midnight-royota`; si la política del script es menor, no avance y pida ayuda (el diagnóstico `SYNC_POLICY_*` lo muestra).
