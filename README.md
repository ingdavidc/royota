# 📶 Hotspot Fichas ROYOTA

Sistema web de venta y gestión de fichas (vouchers) para Hotspot MikroTik RouterOS v7.

## 🚀 Quick Start

```bash
# 1. Clonar y configurar
cp .env.example .env
# Editar .env con tus datos de MikroTik

# 2. Con Docker (recomendado)
docker compose up -d

# 3. Sin Docker (desarrollo)
npm install
npm run seed    # Crear planes de ejemplo
npm run dev     # Iniciar en modo desarrollo
```

## 📋 Endpoints

| Ruta | Descripción |
|------|-------------|
| `http://localhost:3000` | Portal cautivo (para clientes) |
| `http://localhost:3000/login` | Login admin |
| `http://localhost:3000/admin` | Panel de administración |

En el inventario del panel, cada nombre de plan muestra por separado las fichas físicas y la reserva del bot para entregas en línea. Los avisos de stock y la estimación de reposición se calculan sobre las fichas físicas y las ventas presenciales registradas. La tabla va ordenada por duración del plan. En la sección Fichas, el filtro muestra cada nombre de plan una sola vez y reúne las fichas de los planes repetidos con ese nombre. El historial de lotes muestra cuántas fichas de cada lote siguen disponibles, vendidas sin usar, en uso o usadas, sin lecturas adicionales.

## 🤖 Automatización WhatsApp + IA (Daviplata & Llave Bre-B)

El sistema incluye venta 100% automatizada por WhatsApp mediante lectura de comprobantes con **Google Gemini Flash**:

1. El cliente escribe al WhatsApp ("Hola", "Planes", etc.) y recibe el menú de precios y medios de pago.
2. Transfiere a **Daviplata** o **Llave Bre-B** (`3174251419`).
3. Envía la captura del comprobante por WhatsApp.
4. La IA (Gemini Flash) analiza monto, número de autorización, cuenta de destino y valida contra fraudes (comprobantes duplicados).
5. Se despacha y entrega la ficha de internet de inmediato en el chat.
6. Vinculación fácil con código QR desde el panel admin (`/admin#whatsapp`) o desde la terminal al arrancar.

### Variables en `.env`:
```env
WHATSAPP_ENABLED=true
GEMINI_API_KEY=tu_api_key_gratis_de_google_ai_studio
PAYMENT_PHONE=3174251419
DAVIPLATA_PHONE=3174251419
BREB_KEY=3174251419
```

## 🔑 Credenciales por defecto

- **Usuario:** `admin`
- **Contraseña:** `admin123`

> ⚠️ Cambiar inmediatamente en producción.

## 📂 Estructura

```
├── Dockerfile
├── docker-compose.yml
├── package.json
├── src/
│   ├── server.js              # Express app
│   ├── config.js              # Variables de entorno
│   ├── database.js            # SQLite schema + init
│   ├── seed.js                # Datos de ejemplo
│   ├── middleware/auth.js     # JWT middleware
│   ├── routes/
│   │   ├── auth.js            # Login, password
│   │   ├── plans.js           # CRUD planes
│   │   ├── vouchers.js        # Generar, vender, activar
│   │   └── mikrotik.js        # Estado del router
│   └── services/
│       ├── mikrotik-api.js    # Cliente REST API MikroTik
│       └── cleanup-scheduler.js # Limpieza automática
└── public/
    ├── index.html             # Portal cautivo
    ├── login.html             # Login admin
    ├── admin.html             # Panel completo
    ├── css/
    └── js/
```

## Modo vendedor del bot de WhatsApp

El vendedor de caseta puede consultar las fichas activas, las ventas y el estado de una ficha, y cambiar una ficha reclamada desde WhatsApp.

- Se activa solo si existen `SELLER_WHATSAPP_PHONES` (números autorizados, separados por comas) y `SELLER_PIN_HASH`.
- Para generar `SELLER_PIN_HASH`: `node scripts/generar-pin-vendedor.cjs`. El PIN no se guarda en ningún sitio.
- Flujo: el vendedor escribe `vendedor`, luego su PIN. La sesión dura 10 minutos. Tres PIN incorrectos bloquean el acceso 30 minutos.
- Menú numerado: `1` fichas activas, `2` ventas (submenú: `1` hoy, `2` semana de lunes a hoy, `3` mes, `0` volver), `3` cambiar una ficha reclamada (pide la ficha reclamada, la nueva y confirma con `1`), `4` estado de una ficha, `5` código del restaurante, `6` ficha de emergencia, `9` menú, `0` salir o cancelar. Las ventas usan el mismo criterio de fecha que el panel y muestran solo las fichas en efectivo: las compras en línea se ven únicamente en el panel.
- Estado de una ficha (`4` y el código, o `estado ABC123`): dice si está lista para activar, en uso (cuándo se activó, cuánto le queda y cuándo vence), vencida o anulada. Usa el tiempo registrado en el servidor; no comprueba si el celular está conectado en ese instante. No muestra cómo se pagó.
- Reglas del cambio: mismo plan, la ficha nueva debe estar disponible y la reclamada debe tener como máximo 15 minutos desde su activación o venta. Si nunca se activó, se anula sin límite de tiempo. La venta pasa a la ficha nueva, se guarda un registro en `seller_actions` y se envía al router la orden de quitar la ficha anterior, que se aplica en la siguiente sincronización.
- **Ficha de emergencia (`6`).** Para cuando se acaban las impresas: el vendedor elige el plan, confirma y recibe el código solo cuando el router lo confirmó. Es una ficha normal de la caseta (la venta se registra al activarla) con `pool_type: emergencia`. Tope de 20 al día entre todos (`emergency_vouchers/AAAA-MM-DD`); el administrador lo cambia en la misma opción con `tope 30` (0 a 50; 0 las apaga) y recibe un aviso por cada una que pida otra persona. Queda registro en `seller_actions`. Las que nadie activó se anulan después de medianoche. No usar como reemplazo de las impresas: cada ficha ocupa memoria del router. Prueba: `scripts/test-ficha-emergencia.cjs`.
- **WhatsApp con nombre de usuario (@…).** Esas personas no muestran su número y al bot solo le llega un identificador. El bot le pregunta a WhatsApp cuál es el identificador de los números de `SELLER_WHATSAPP_PHONES`. Si no coincide, responde con un código de 4 números. El administrador (el primer número de esa lista) entra a su menú, elige *7. Vendedores* → *1. Autorizar un WhatsApp nuevo* y escribe el código. El permiso se guarda en `seller_access` y sigue pidiendo el PIN; se quita en el mismo menú. No hace falta tocar Render.
- **Historial en el panel (*Bot WhatsApp → Conversaciones*).** `src/services/chat-history.js` guarda en `whatsapp_chats` lo que escriben clientes y vendedores y lo que responde el bot, 30 días y solo para el administrador. El PIN no se guarda y los códigos de las fichas y del restaurante quedan tapados. Los mensajes se juntan un minuto y se escriben sin lecturas; abrir la lista cuesta una lectura por chat y día. Al cliente se le avisa una sola vez que la conversación queda registrada. Si la base falla, el bot responde igual. `ENABLE_CHAT_HISTORY=false` lo apaga. Prueba, con el emulador: `node scripts/test-historial-chats.cjs`.
- Los mensajes del modo vendedor no pasan por la IA. Prueba: `node scripts/test-whatsapp-vendedor.cjs`.

## Pantalla principal del portal

`docs/index.html` cabe en una sola pantalla, sin deslizar, desde 360×553: casilla de la ficha, *Comprar ficha en línea* y tres accesos (*Dónde comprar*, *Ayuda* y *Avisos*) que abren su ventana. Los avisos se editan en el panel, como antes; si están apagados, el acceso no se muestra. Si algo se agrega a la pantalla principal, hay que comprobar que siga cabiendo en 360×560. Los estilos están al final de `css/portal.css`, bajo `.una-pantalla`; `login.html` usa el mismo archivo y no cambia.

## Pagar el consumo del restaurante

En el sitio no hay datos móviles. Un cliente del restaurante puede pagar su cuenta sin comprar ficha: escanea el QR (lo conecta al WiFi), el portal se abre solo, escribe en la misma casilla de las fichas el código impreso junto al QR, toca *Conectar al Internet*, confirma con *Empezar mis 3 minutos* y paga. La pantalla principal no lo anuncia: solo lo sabe quien lee la hoja.

- Se activa solo si existe `MEAL_ACCESS_CODE` en Render (4 o 5 números: las fichas tienen 6 caracteres o más, así no se confunden). Cambiarla deja sin efecto el código anterior; borrarla apaga el servicio.
- Cualquier vendedor puede ver y cambiar el código desde WhatsApp (`5`, 4 números y confirmar). Se guarda en `meal_config/current`, queda anotado en `seller_actions` y manda sobre el de Render hasta que alguien cambie el de Render. Al cambiarlo hay que corregir la hoja: `generar-qr-restaurante.cjs` con `-` en lugar del código deja el espacio en blanco.
- Usa el mismo filtro de la compra en línea (perfil `royota-checkout`): no abren WhatsApp, redes sociales, video ni juegos. Si el router no confirma el filtro, no entrega acceso ni gasta intentos.
- Límites por día de Colombia: 2 intentos por MAC, aparte de los de la compra en línea, y 60 accesos en total (`MEAL_ACCESS_DAILY_MAX` lo cambia). El router corta a los 3 minutos aunque el servidor no responda.
- No crea ventas ni fichas. Guarda los intentos en `meal_access` y el total del día en `meal_days`. No impide que alguien cambie la MAC de su celular: para eso está el tope del día.
- Hoja para imprimir: `node scripts/generar-qr-restaurante.cjs "<nombre del WiFi>" <código> hoja.html`.
- Página: `docs/consumo.html`. Servidor: `src/services/meal-access.js` y `POST /api/vouchers/trial/meal`. Prueba, con el emulador: `node scripts/test-consumo-restaurante.cjs`.

## Intentos de compra en línea

El *Centro de monitoreo técnico* lista los intentos de las últimas 48 horas y hasta dónde llegó cada uno: vio el plan, tocó «Pagar en línea», recibió el acceso, abrió la página de pago o pagó. Los pasos se guardan en `payment_steps`, aparte de la orden: si no se pueden escribir, la compra sigue igual. Solo lo ve el superadministrador. Prueba: `node scripts/test-pasos-compra.cjs`.

## Consumo de la base de datos

El *Centro de monitoreo técnico* del panel muestra cuánto del cupo gratis diario de Firestore ha usado el servidor (50.000 lecturas, 20.000 escrituras). La suma se guarda cada 15 minutos en `telemetry/firestore_usage`, así que un reinicio no la pone en cero. Al 60 % y al 85 % avisa una vez por WhatsApp a `ALERT_PHONE`. No cuenta lo que consulta el panel desde el navegador. Prueba: `node scripts/test-consumo-base.cjs`.

## Revocar una ficha

«Revocar» en el panel llama directo a `POST /api/vouchers/revoke/<código>`. El servidor marca la ficha como revocada y encola `REMOVE_<código>`: en el siguiente SYNC el router cierra la sesión, borra la cookie, la tarea de vencimiento y el usuario. El panel no debe cambiar el estado en Firestore antes de llamar: el servidor respondería «ya está revocada» y no enviaría el borrado. Prueba, con el emulador: `node scripts/test-panel-revocar.cjs`.

**Lecturas de la base de datos.** El plan gratuito de Firestore da 50.000 lecturas por día y se renueva hacia las 3:00 a. m. de Colombia. El 25-dic-2026, con el sitio lleno, se agotaron a las 5:30 p. m.: cada visita al portal leía ajustes, planes y casetas (12 o más), y el panel releía todas las fichas y ventas con cada cambio. Desde entonces:
- El portal no lee Firestore. Pide `/api/settings/public`, `/api/plans` y `/api/kiosks`, que el servidor guarda 5 minutos en memoria. Cada visita gasta una lectura, la de los intentos de pago de ese celular (y pocas más si ya hizo un pago en línea): 300 visitas pasan de unas 3.900 lecturas a unas 310. Un cambio de precios o avisos tarda hasta 5 minutos en verse.
- El panel lee cada ficha y cada venta la primera vez que se abre en un navegador. Los días cerrados (hasta las 6 a. m. del día siguiente) quedan guardados en ese navegador, y al abrirlo de nuevo solo lee las fichas disponibles y lo de hoy. Con el panel abierto, cada cambio cuesta una lectura. Una vez por semana vuelve a leer todo; cerrar la sesión borra lo guardado. Un cambio hecho a mano en la base sobre una ficha o venta de días anteriores puede tardar hasta una semana en verse, o hasta cerrar la sesión y volver a entrar.
- Prueba: con el emulador, `node scripts/test-lecturas-gratis.cjs`.

**Ventas sin base de datos.** Si la cuota se agota, el servidor activa las fichas en efectivo con su copia local (SQLite) y el cliente navega. No funcionan la compra en línea, las ventas del bot ni el panel. `src/services/offline-sales.js` se encarga del resto:
- Cada ficha activada así queda en la tabla `offline_activations`. Cuando la base responde otra vez (revisa cada 2 minutos), la ficha y su venta se registran en una sola operación y con la hora real. No toca una ficha que ya figure usada, vencida o anulada, así que una venta no se repite.
- La copia local se borra al reiniciar el servidor. Por eso, al publicar, el servidor nuevo le pide al que sigue atendiendo sus fichas usadas (`GET /api/vouchers?status=used_group`, hasta 10 segundos) y registra las que falten. En un reinicio de Render sin servidor anterior ese traspaso no es posible.
- El dueño recibe un WhatsApp cuando la base lleva más de 5 minutos sin responder y otro cuando vuelve, con las ventas registradas (nunca entre las 10 p. m. y las 7 a. m.).
- **Con la cuota agotada no se debe reiniciar ni publicar el servidor:** al arrancar vuelve a leer toda la base y, si no puede, responde 503 hasta que la cuota se renueve.
- Prueba: con el emulador, `node scripts/test-ventas-sin-base.cjs`.

## Salud del router por Cloud SYNC

- **Reporte de memoria (solo lectura).** Cada 15 minutos, y en el primer SYNC tras arrancar el servidor, la respuesta del SYNC incluye un script que no cambia nada. El script informa el espacio libre de la flash, los archivos grandes, el número de reglas de filtro y de reglas viejas `ROYOTA checkout drop v1`, y los errores `could not save` del registro. El router lo envía a `GET /api/mikrotik/sync/storage`, que valida los datos (solo números y texto saneado) y los guarda en Firestore, en `telemetry/mikrotik_storage` (como máximo una vez por minuto).
- **Dispositivos autorizados (ip-binding `bypassed`).** El binding evita el PIN, pero la regla `BLOQUEO HERMETICO` (`forward`, `hotspot=!auth`) corta su tráfico. Por cada binding `bypassed` con MAC, el SYNC asegura una regla `ROYOTA exento <MAC>`: `accept` desde `bridge-hotspot` solo hacia la lista `WAN`, de modo que no abre la red de administración ni el tráfico entre clientes. La regla se crea una sola vez (comprobación por comentario exacto), con un tope de 60 reglas, y se retira cuando el binding desaparece o deja de ser `bypassed`. Se aplica cada 10 minutos y justo después de entregar bindings, así que tras un apagón se recupera sola.
- `ENABLE_EXEMPT_FIREWALL=false` retira todas las reglas `ROYOTA exento` en el siguiente ciclo y no crea más.
- **Una ficha, un equipo.** Con las reglas anteriores (cada 10 minutos) viaja `src/services/mikrotik-share-guard.js`, que solo escribe lo que falte:
  - Una regla `mangle` (`forward`, `hotspot=to-client,auth`, `ROYOTA sin compartir v1`) entrega con TTL=1 lo que llega de internet a quien ya entró con su ficha. Ese equipo navega, pero no puede reenviar los paquetes a otro por hotspot, Bluetooth o USB.
  - No se aplica a quien aún no entra, a la cortesía para pagar (lista `royota-checkout`), a los equipos propios (`192.168.20.2` a `.20` y los autorizados sin PIN) ni al SYNC, que sale por la WAN. Necesita FastTrack apagado, como hoy. No se crea si quedan menos de 150 KB libres en la flash.
  - Apagado automático: si con la regla puesta hay al menos tres clientes que en más de 3 minutos recibieron menos de 150 KB, y son la mitad o más de los conectados, el servidor la retira en el siguiente SYNC y guarda `auto_off: true` en `telemetry/mikrotik_share`. Para reactivarla hay que poner `auto_off` en `false` y reiniciar el servidor.
  - Los perfiles de las fichas vuelven a `shared-users=1` si alguno permite más de un equipo a la vez.
  - El router informa el resultado a `GET /api/mikrotik/sync/share-guard` y se guarda en `telemetry/mikrotik_share`: `share_rule` (1 si la regla está activa), `voucher_profiles`, `bound_profiles` (los que además ligan la ficha al primer equipo), `fixed_profiles`, `long_sessions` (clientes con más de 3 minutos) y `silent_sessions` (los que casi no recibieron datos).
  - Límites: no frena las aplicaciones de proxy ni a un equipo que copie la MAC y la IP de un cliente conectado. En una red WiFi abierta el router no puede distinguirlos.
  - `ENABLE_SHARE_GUARD=false` retira la regla en el siguiente ciclo. Revertir el commit no la retira del router: primero hay que apagarla con esa variable. Prueba, con el emulador: `node scripts/test-un-equipo.cjs`.
- **Las fichas de 1 hora duran la hora completa.** Los perfiles `1 Hora Basico` y `1 Hora Premium` tenían un `on-login` que borraba la ficha con un programador `interval=1h start-time=startup`: RouterOS cuenta ese intervalo desde el arranque del router, así que todas se cortaban en el mismo minuto de cada hora. `src/services/mikrotik-hour-guard.js` viaja cada 10 minutos y tras un arranque, vacía ese `on-login` y quita los programadores `exp-` que dejó; solo escribe si los encuentra. El tiempo lo llevan `limit-uptime` y el cierre del servidor, como en 5 horas y 1 día.
  - El router informa a `GET /api/mikrotik/sync/hour-guard` y se guarda en `telemetry/mikrotik_hour` (`still_faulty` y `timers_left` deben ser 0). `ENABLE_HOUR_GUARD=false` deja de enviarlo. Revertir el commit no repone el script viejo. Prueba, con el emulador: `node scripts/test-hora-completa.cjs`.
- **Clima encima del logo del portal.** Dibujo animado, temperatura y aviso corto («Posible lluvia: 4 p. m.»). Es un pronóstico por horas de MET Norway, no un termómetro en el sitio.
  - Lo consulta el servidor (`src/services/weather.js`), como máximo cada 3 horas y solo si alguien abre el portal; lo guarda en memoria y lo entrega en `GET /api/weather`. No usa Firestore ni el router. Su licencia (CC BY 4.0) pide el crédito que aparece en «Ayuda».
  - Si falla o el dato tiene más de 18 horas, el portal queda como siempre. En ventanas de menos de 546 px de alto no se muestra. `ENABLE_WEATHER=false` lo apaga. Prueba: `node scripts/test-clima.cjs`.
- **Consumo de internet por día.** Panel → Dashboard → «Consumo de internet»: descarga, subida, pico de velocidad y su hora, tiempo casi lleno y máximo de clientes, para decidir cuándo ampliar el plan con el proveedor.
  - Cada minuto el SYNC lleva una consulta de solo lectura (`src/services/internet-usage.js`) con los contadores de la interfaz de la ruta de salida; si no la encuentra usa `ether1`. El router responde a `GET /api/mikrotik/sync/internet`. Nunca viaja junto con otro reporte.
  - Se guarda por horas (Colombia) en `telemetry/internet_AAAA-MM`: una lectura por arranque y unas 96 escrituras al día. El pico es el promedio del minuto más cargado. «Casi lleno» es más del 80 % del plan; el consejo sugiere ampliar si en 3 de los últimos 7 días hubo 30 minutos o más así.
  - `INTERNET_DOWN_MBPS` es la bajada contratada (100 si no está): cambiarla al ampliar el plan. `ENABLE_INTERNET_USAGE=false` deja de medir. Prueba, con el emulador: `node scripts/test-consumo-internet.cjs`.
- **Lista de dispositivos autorizados en el panel.** El router envía su lista real de ip-binding (MAC, IP, tipo, si está desactivado y nombre) en dos momentos: con el reporte de memoria y justo después de recibir un cambio de bindings. El script es de solo lectura y usa `POST /api/mikrotik/sync/bindings-report` con el token del SYNC y TLS verificado. El servidor valida cada línea y guarda como máximo 200 dispositivos en `telemetry/mikrotik_bindings`, en el campo de texto JSON `items_json`, como máximo una vez cada 10 segundos. La sección IP Binding del panel une esa lista con la suya y marca cada equipo como «Activo en el router», «Aún no está en el router», «Desactivado en el router» o «Solo en el router». Si el router todavía no envió la lista, el panel lo indica. Pruebas: `node scripts/test-salud-router.cjs` y, con el emulador de Firestore, `node scripts/test-lista-bindings-ruta.cjs`.
- **Varios registros de una misma MAC.** RouterOS admite varios ip-binding con la misma MAC si la IP es distinta.
  - Al entregar un binding, el SYNC busca solo la entrada exacta: la MAC con esa IP, o la MAC sin IP (`find where mac-address=X and !address`). Si falta, la crea; si existe, actualiza su tipo y su nombre. No toca las demás entradas de esa MAC y confirma solo si la entrada exacta existe (`src/services/mikrotik-binding-line.js`).
  - Antes, una segunda entrada de la misma MAC hacía fallar el `set` y la operación quedaba sin confirmar. El servidor la reenviaba cada 15 segundos.
  - Tras entregar bindings, las reglas de exentos se aseguran como máximo cada 30 segundos, y la lista se envía como máximo una vez por minuto. Un aviso que cae dentro de esa ventana se envía al terminar.
  - El panel guarda un documento por MAC, con el mismo id que usa el servidor. La tabla muestra una fila por cada pareja MAC + IP y oculta los documentos repetidos. Al borrar, avisa si la MAC tiene varios registros, porque el router los quita todos, y borra también los otros documentos de esa MAC.
- **Estado de conexión de los equipos autorizados.** El router envía este reporte junto con la lista de dispositivos, por `POST /api/mikrotik/sync/devices-report`. El script es de solo lectura.
  - Por cada MAC de ip-binding, una sola vez aunque tenga varios registros, informa:
    - la IP, la interfaz y el estado que ve en ARP;
    - el préstamo DHCP: IP, estado, nombre del equipo, si es dinámico y la última señal (`last-seen`);
    - el host del hotspot: IP, `bypassed`, `authorized` y tiempo sin tráfico;
    - si tiene su regla `ROYOTA exento` y cuántos paquetes ha dejado pasar.
  - Además informa los servidores DHCP con sus rangos, el hotspot, las reservas DHCP y hasta 20 equipos que el router ve en ARP con el mismo fabricante (los primeros 3 bytes de la MAC) que alguna MAC autorizada, pero que no están autorizados. Esto último sirve para detectar una MAC mal escrita.
  - Los nombres se sanean en el router y otra vez en el servidor. El servidor guarda el resultado en `telemetry/mikrotik_devices`, en los campos de texto JSON `items_json`, `near_json` y `net_json`.
  - El panel solo dice «Conectado» si el hotspot tiene activo el equipo o si su ARP está en `reachable`. El ARP y el préstamo DHCP duran horas después de que el equipo se va, así que por sí solos no cuentan. En cada fila muestra:
    - «Conectado · navega sin PIN»;
    - «Conectado · entró con ficha»;
    - «Conectado con la IP X, pero este registro pide la Y», porque un registro con IP solo aplica si coinciden la MAC y la IP;
    - «No está conectado ahora», con la última señal si se conoce.
  - Los equipos parecidos aparecen en una nota debajo de la tabla. Pruebas: `node scripts/test-salud-router.cjs` y, con el emulador, `node scripts/test-lista-bindings-ruta.cjs`.
- **Rango de los equipos (`src/services/mikrotik-equipment-range.js`).** Los equipos propios (AP, TV, tablet, celular del administrador) usan de `192.168.20.2` a `192.168.20.20`, y los clientes desde `192.168.20.21`. Cada 10 minutos, y enseguida tras entregar un binding, el router asegura por cada MAC con un binding `bypassed` habilitado:
  - que quede exenta por MAC. Un binding con IP solo aplica si el equipo tiene justo esa IP; por DHCP casi nunca coincide. El router agrega un registro sin IP con el comentario `ROYOTA MAC <nombre>`, y el panel lo muestra en la misma fila del equipo;
  - que tenga una IP reservada en el DHCP, con el comentario `ROYOTA equipo <MAC>`. Usa la IP de su binding si está en el rango y libre; si no, la que ya usa o la primera libre. Crea la reserva y quita el préstamo dinámico: el equipo sigue con su IP y con internet hasta que renueva, y ahí toma la reservada. La reserva lleva el identificador DHCP del equipo, porque los AP Ruijie tienen un monitor (`dhcpmon_discover`) que pide otra IP con la misma MAC;
  - que el rango de clientes del DHCP no empiece antes de `192.168.20.21`.
  - Respeta las reservas y los bindings hechos a mano. Solo borra lo que lleva sus propios comentarios, cuando la MAC deja de estar exenta. Si no encuentra `bridge-hotspot` con un solo hotspot, un solo DHCP y la IP `192.168.20.1`, no cambia nada.
  - `ENABLE_EQUIPMENT_RANGE=false` retira los registros y las reservas que creó. El inicio del rango de clientes no se devuelve solo.
- **Uso del disco.** Al arrancar el servidor y luego cada 6 horas, el router envía a `POST /api/mikrotik/sync/disk-report` la lista de archivos con su tamaño, los paquetes instalados, las funciones que escriben en flash y los últimos avisos del disco. El script es de solo lectura y no envía el contenido de los archivos. El resultado queda en `telemetry/mikrotik_disk`.
- **Recuperación del disco lleno (`src/services/mikrotik-disk-recovery.js`).** Una versión vieja del acceso de pago repitió 78 reglas `ROYOTA checkout drop v1` hasta 20.565 y llenó la flash. Con el disco en 0 el router no guarda cambios, y cada apagón lo devuelve a esa configuración. Además, con esas reglas cada consulta al cortafuegos tarda segundos: tras el apagón del 24 de diciembre los reportes y las reglas de los equipos autorizados se acumularon, y tardaron más de 30 minutos en quedar listos.
  - **La limpieza va primero y sola.** Empieza al arrancar el servidor, tras un reinicio del router o cuando un reporte trae repetidas. El router recibe pasos cortos e informa el resultado de cada uno en `GET /api/mikrotik/sync/disk-step`; con ese resultado, el paso siguiente sale en el próximo SYNC. Si el primer paso o su resultado se pierde, se repite al minuto; los siguientes, a los 2 minutos.
  - **Una cosa pesada por SYNC.** Los reportes y las reglas de los equipos esperan a que termine la limpieza y salen enseguida. Si no llega ningún resultado, siguen a los 10 minutos. La recarga de fichas y dispositivos espera solo el primer resultado, máximo 2 minutos, y no viaja con los reportes para que la respuesta no pase de 64 KB.
  - **Espacio.** RouterOS guarda la configuración como un diario, en archivos de unos 128 KB. Borrar una regla también escribe, así que hace falta espacio para poder liberar espacio: en el laboratorio, con 160 KB libres o más cada tanda queda guardada y deja más espacio que la anterior; con 140 KB o menos el borrado no queda guardado. El hEX S real se comportó peor el 24 de diciembre: 600 borradas dispersas gastaron todo el espacio (de más de 160 KB a 4 KB) y desde entonces no guarda. Con menos de 160 KB, el paso hace que el router compacte su configuración, en este orden y solo mientras siga faltando espacio:
    1. Libera el historial de la consola (`/console clear-history`, solo la lista de comandos escritos en la terminal). Quedan unos 220 KB libres.
    2. Si el router lo niega o no alcanza, quita una página de fábrica del hotspot que ROYOTA no usa: primero `radvert.html` (anuncios; 1,2 KB) y, solo si todavía hace falta, `xml/WISPAccessGatewayParam.xsd` (esquema de WISPr; 4,2 KB). Con la primera quedan unos 188 KB libres. No quita nada si algún perfil tiene `advertise=yes`. Las demás páginas de `xml/` se quedan: las piden los iPhone para abrir el portal.
    3. Quita `auto-before-reset.backup` (24,8 KB), el respaldo que el router guardó solo antes de configurarse en noviembre.
    4. Agrega y quita una regla deshabilitada, hasta 5 veces: el router solo reintenta guardar cuando algo cambia.
  - **Permisos.** Cuentan los del programador `cloud-sync-scheduler`, no los del script (`read,write,test`). El instalador crea el programador con todos. Si quedó limitado a `read,write,test`, el router niega liberar el historial y borrar respaldos, y además no comparte las variables globales entre un SYNC y el siguiente. Por eso ningún candado del script funciona y los SYNC se enciman. La limpieza no depende de eso: si dos pasos se enciman, la primera copia de cada regla nunca se borra.
  - **Si no consigue espacio** en tres intentos, limpia solo en memoria: no queda guardado, pero el router vuelve a responder. En el siguiente arranque vuelve a intentar guardar.
  - **Qué borra.** Conserva la primera copia de cada una de las 78 reglas y borra las demás, de 600 a 1.800 por paso según el espacio libre. No reinicia el router, no borra otros archivos y no toca ninguna otra regla. `ENABLE_DISK_RECOVERY=false` lo apaga.
  - **Dónde se ve.** En `telemetry/mikrotik_storage`: `disk_cleanup` (repetidas que faltan), `disk_relief` (cómo consiguió el espacio), `disk_sched_policies` (permisos del programador; 10 son todos), `v1_rules` y `free_hdd`.
  - Laboratorio CHR 7.25.1 con esta ruta y el emulador de Firestore, arrancando con el disco en 0, unas 19.900 reglas repetidas y un SYNC viejo cada 5 segundos: en 8,3 minutos quedaron una copia de cada regla, 4,1 MB libres, las reglas de los equipos y todos los reportes.
  - Pruebas: `node scripts/test-recuperacion-disco.cjs` y, con el emulador, `node scripts/test-lista-bindings-ruta.cjs`.
- **Copia de las reglas del cortafuegos (`src/services/mikrotik-filter-backup.js`).** Con el disco lleno el router deja a medias lo que guarda. En el laboratorio, 2 de cada 5 apagones en ese estado lo hicieron arrancar con `/ip firewall filter` vacío, salvo la primera regla; las demás tablas quedaron bien. Se perderían la protección del router, el aislamiento entre clientes y los límites del acceso de pago.
  - **Copia.** Con el router tranquilo se le pide la lista una vez al día (`POST /api/mikrotik/sync/filter-report`, solo lectura). Se guarda en Firestore, en `router_backup/filter`, que los clientes no pueden leer. No incluye las reglas `ROYOTA exento`, porque el servidor las rehace solo. Si la lista trae una propiedad desconocida o llega cortada, no se guarda.
  - **Reposición.** Tras cada arranque, antes de la recarga de fichas (que espera máximo 2 minutos), se compara la lista del router con la copia. Lo que falte se crea de nuevo en su lugar y se vuelve a comparar. El router comprueba que su lista no haya cambiado, así que un envío repetido no duplica reglas. También cuenta el arranque de dos apagones seguidos.
  - **Límites.** Nunca borra ni cambia reglas, y sin un arranque de por medio no repone nada. Una lista a la que le faltan reglas no reemplaza la copia: queda en `router_backup/filter_otra`. Si alguien quita una regla a mano y quiere que siga así, hay que borrar `router_backup/filter` para que se tome otra copia; si no, vuelve en el siguiente arranque. Cuando el propio servidor envía un cambio de reglas (acceso de pago, protección), la copia se descarta sola.
  - **Dónde se ve.** En `telemetry/mikrotik_storage`: `filter_backup` (estado), `filter_backup_rules`, `filter_backup_at` y, si hubo reposición, `filter_restored` y `filter_restored_at`. `ENABLE_FILTER_BACKUP=false` lo apaga.
  - Pruebas: `node scripts/test-reglas-nube.cjs`.
- **Pagar en línea desde el WiFi: filtro ligero (`src/services/mikrotik-lite-access.js`).** En el sitio no hay datos móviles. Para pagar sin ficha, el portal pide un acceso temporal de 5 minutos, y solo se entrega si el router confirma que tiene el filtro. El filtro v2 se perdió en el apagón del 8-dic-2026 y no se puede volver a instalar con el disco casi lleno: en el laboratorio, con 188 KB libres bajó a 16 KB, y con 120 KB llenó el disco y se perdieron reglas.
  - **Qué hace.** Aprovecha las 78 reglas `ROYOTA checkout drop v1`, que ya están guardadas. Agrega solo lo que falte: el perfil, el enlace y dos reglas `ROYOTA checkout lite`. No borra nada. Medido desde el estado real: usa unos 8 KB, y ningún apagón durante el cambio dañó otras reglas.
  - **Qué abre.** Durante el acceso temporal también abren otras páginas y las aplicaciones de los bancos, porque Nequi y DaviPlata se aprueban en la aplicación. Siguen los límites de 5 minutos, 75 MB y 2 veces al día por equipo. Se rechazan las comprobaciones de internet de Android, que cerrarían la ventana del portal a mitad del pago; la de Apple pasa.
  - **Cuándo se envía.** Si el router responde tres veces seguidas que falta, lleva 10 minutos encendido, tiene 150 KB libres, conserva las 78 reglas y no tuvo errores de guardado en 2 horas. Máximo tres envíos por arranque del servidor. `ENABLE_PAYMENT_ACCESS_LITE=false` lo apaga.
  - **Cuánto dura.** Hasta que vence el enlace de pago, 5 minutos después de elegir el plan (`CHECKOUT_TTL_MS`). El router corta en ese momento aunque el servidor no responda. Hasta el 25 de diciembre de 2026 eran 3 minutos: un cliente envió su pago por Nequi a los 165 segundos y se quedó sin internet antes de aprobarlo en la aplicación. El dueño fijó 5 para que no se use como internet gratis. El router acepta el acceso con su reloj hasta 2 minutos atrasado. El portal recomienda Nequi y avisa que DaviPlata envía un código por mensaje de texto.
  - **Qué bloquea (`src/services/mikrotik-payment-block.js`).** Mientras paga, el cliente no puede abrir WhatsApp, redes sociales, video, juegos ni VPN. Las 78 reglas viejas no bastan: Chrome reparte su saludo en dos paquetes y `tls-host` no ve el nombre del sitio. Medido el 25 de diciembre de 2026 con Chrome real: abrían WhatsApp Web, Facebook, Instagram, TikTok, X, YouTube y Netflix. El bloqueo agrega cinco reglas a la misma cadena, así que una ficha activa no pasa por ellas: solo DNS, hora e IPsec por UDP; solo puertos web por TCP; las redes públicas de Meta por dirección; una lista de nombres con `layer7-protocol`, que sí junta los dos paquetes; y ninguna conexión pasa de 5 MB.
    - **Límite.** Es una lista de lo prohibido: noticias, buscadores y otras páginas comunes abren hasta que vence el acceso. Cerrar todo lo demás podría impedir el pago, porque no se conocen todas las direcciones que usan Nequi y las aplicaciones de los bancos.
    - **Cuándo se envía.** Si el router confirma el filtro ligero dos veces seguidas sin el bloqueo. No exige espacio en el disco: con el disco lleno queda en memoria y, tras un apagón, el servidor lo vuelve a enviar. Mientras falta, la compra sigue disponible.
    - **Para cambiar la lista**, editar `BLOCKED_NAMES` o `META_NETWORKS` y publicar: el router reemplaza la versión anterior. `ENABLE_PAYMENT_BLOCK=false` lo retira.
    - Pruebas: `node scripts/test-bloqueo-pago.cjs`.
  - **Dónde se ve.** `GET /api/vouchers/trial/access`: `ready` y `detail`. `ligero-bloqueo` es el filtro ligero con el bloqueo puesto; `ligero`, sin él; `v2`, el filtro completo. Si falta algo dice qué: `complementoN`, `enlaceN`, `orden`, `reglasN` (no están las 78 de base), `repetidas`, `relojN` (segundos de desfase del router) o `requisitos`.
  - Pruebas: `node scripts/test-acceso-ligero.cjs` y, con el emulador de Firestore, `node scripts/test-acceso-ligero-ruta.cjs`.
  - **Compra completa en un navegador.** `node scripts/test-portal-pago-wifi.cjs`, con el emulador y Chrome, recorre el portal como un cliente: elige el plan, entra con el acceso temporal, abre la página de pago, vuelve y queda conectado con la ficha. Hay que correrla antes de publicar cualquier cambio en pagos, cortesía o portal. Del 1 al 24 de diciembre de 2026 el servidor respondió el acceso temporal con el vencimiento vacío: el portal lo rechazaba, y las pruebas por separado no lo detectaron.
  - **La página del router después de entrar.** Tras aceptar el acceso temporal, el router no salta al portal: muestra su `alogin.html` y a los 2 segundos abre la dirección de regreso, pero la escribe con `&amp;` en lugar de `&` (RouterOS 7.25.1). `getQueryParam` del portal acepta las dos formas; sin eso no encuentra la orden y el cliente vuelve al inicio sin poder pagar. La copia de esa página que tiene el router del sitio está en `scripts/fixtures/alogin-router-sitio.html` y es la que usa la prueba; `PAGINA_ROUTER=<archivo>` prueba otra.
  - **Si el cliente pierde la ventana después de pagar.** El iPhone puede cerrar la ventana del WiFi cuando el cliente pasa a la aplicación del banco, y ahí se pierde la compra guardada en el portal. `GET /api/vouchers/trial/status?mac=` devuelve en `paidReference` el pago aprobado hoy por ese equipo cuya ficha nadie ha usado. El portal lo recupera solo al volver a abrir y conecta el teléfono. Una ficha en uso, un pago sin aprobar o la compra de otro equipo no se devuelven.
  - **Sin la advertencia del navegador.** En la compra en línea, el portal entra al router navegando a `/login?username=…&dst=…` y no enviando un formulario. Cuando un formulario pasa de https a http, Chrome muestra una pantalla completa («La información que estás a punto de enviar no está protegida») cuyo botón principal es «Ir atrás», y Safari pregunta si se quiere enviar de todas formas. Aplica al acceso temporal y a la ficha recién pagada. Las fichas de caseta siguen usando el formulario. `test-portal-pago-wifi.cjs` falla si la advertencia aparece durante la compra.
  - **Reserva de fichas en línea.** El servidor mantiene 5 fichas listas por plan (`pool_type = bot_pool`) y las lee por estado `available`. Antes contaba también las vendidas: al acumularse 120 dejaba de ver las listas y creaba de más en el router. Prueba: `node scripts/test-reserva-enlinea.cjs`, con el emulador.
  - **Un pago aprobado siempre termina en una ficha real.** Si Firestore falla mientras se reserva la ficha, la orden queda pendiente y se reintenta; antes se entregaba un código inexistente. Cada 10 minutos el servidor consulta a Wompi las órdenes pendientes de las últimas 26 horas y entrega las pagadas aunque el cliente haya cerrado el portal (`src/services/payment-reconciler.js`). Las peticiones a Firestore se cortan a los 30 s (`FIRESTORE_TIMEOUT_MS`). Si el pago es rechazado, el portal ofrece el segundo intento del día. Pruebas: `node scripts/test-pago-firme.cjs` (sin red) y `test-portal-pago-wifi.cjs` (emulador y navegador).
- Pruebas: `node scripts/test-salud-router.cjs`. El laboratorio CHR aplica los scripts reales con el disco virtual desechable.
- **Recarga de fichas tras un reinicio del router.** Si el router no pudo guardar su configuración (por ejemplo, con la flash llena), al reiniciar vuelve a una copia vieja: pierde las fichas creadas después y recupera las que ya se habían quitado. Por eso, en cada SYNC el servidor calcula la hora de arranque del router a partir del uptime y la guarda en `telemetry/mikrotik_boot`. Si esa hora avanza más de 2 minutos, el router se reinició. Entonces el servidor reenvía, en tandas de 80 líneas, dos cosas:
  - el alta idempotente de las fichas vigentes (`available`, `sold` y `active` sin vencer). Las activas se recrean solo con el tiempo que les queda, y las fichas que ya existen en el router no se modifican;
  - la baja de las fichas `expired` y `revoked`.

  La pasada se repite a los 10 minutos. Si falla la lectura de Firestore, reintenta al minuto. Pruebas: `node scripts/test-recarga-reinicio.cjs`.
- **Dispositivos autorizados tras un reinicio.** Si el router no pudo guardar su configuración, al reiniciar también pierde los ip-binding agregados después.
  - Al detectar el reinicio, el servidor guarda en memoria la última lista que reportó el router (`telemetry/mikrotik_bindings`). Lo hace en ese momento, antes de que el router reporte la lista de su configuración vieja.
  - En cada pasada, antes de las fichas, envía una línea por cada pareja MAC + IP. La línea crea la entrada exacta si falta o ajusta su tipo y su nombre (`buildBindingUpsert` sin ACK).
  - Omite los desactivados, los que no tienen MAC y los rangos de IP.
  - No borra nada. Un binding que volvió con la configuración vieja, aunque se hubiera quitado después, sigue ahí y se quita desde el panel.
  - Esas líneas cuentan como entrega de bindings, así que las reglas de exentos y la lista se rehacen enseguida.
  - Si no se puede leer la lista, recarga las fichas igual. Laboratorio CHR: `buildBindingLines` restaura los registros sobre una configuración vieja y repetirlo no duplica.
