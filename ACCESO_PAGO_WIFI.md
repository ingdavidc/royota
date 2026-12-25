# Acceso de pago desde el WiFi (cortesía de 8 minutos) — diseño, pruebas e instalación

Estado: **desarrollado y probado en laboratorio. NO instalado en el MikroTik de producción. NO publicado.**
Documento público: no contiene credenciales, tokens, códigos de fichas ni datos de clientes.

## 1. Qué resuelve
Un visitante sin datos móviles conectado al WiFi puede abrir el portal, pagar con Wompi (tarjeta, PSE, Nequi, etc.) y recibir su ficha, **sin tener navegación general**. Se reutiliza la cortesía existente:
- 8 minutos (3 hasta el 25 de diciembre de 2026), máximo 2 intentos por equipo y día (día de Bogotá), solo para pagar.
- Perfil `royota-checkout` (2M/2M, límite de 8 min y 120 MB).
- Entrega de la ficha en el portal y por WhatsApp (sin cambios).

## 2. Decisión de diseño (Walled Garden vs. filtro propio)
| Opción | Resultado |
|---|---|
| Walled Garden del hotspot | Abre el destino **para todos** los equipos no autenticados (cualquiera navegaría a Wompi y a los bancos sin límite de tiempo ni de intentos) y no admite listas por nombre con TLS moderno de forma fiable. **Descartada.** |
| Filtro con lista blanca por nombre (SNI) **solo para el perfil de cortesía** | Se aplica únicamente a equipos que tienen la cortesía activa; el resto sigue igual. **Elegida.** |

Funcionamiento (RouterOS 7.25.1, sin tocar DHCP, rutas, NAT general, interfaces ni proveedor):
1. Solo el tráfico de `bridge-hotspot` cuyo origen está en la lista `royota-checkout` (la llena el propio hotspot al iniciar sesión el usuario de cortesía y la vacía al terminar) salta a una cadena propia.
2. **Mangle** (`prerouting`): por cada nombre permitido, una regla marca la conexión TLS (puerto 443) cuyo SNI coincide (`tls-host`).
3. **Filtro** (`forward`): deja pasar el inicio de conexión (SYN 443), el ACK corto del saludo y las conexiones ya marcadas; el resto se rechaza (`reject tcp-reset`) y la última regla descarta.
4. Las cadenas se instalan como `a`/`b` y se **intercambian de forma atómica**: cambiar la lista no deja huecos ni restos.
5. Un hash de la lista hace la instalación **idempotente** (reinstalar no duplica nada).

Lista base: portal (`royota.dctelematica.com`, `royota-bot.onrender.com`), Wompi, 3-D Secure/antifraude (Cardinal, Cybersource, ClearSale, Mastercard, Visa, Redeban, Credibanco, 3dsecure.io), PSE/ACH, Nequi, Daviplata, Bancolombia y los principales bancos colombianos (45 entradas). Se amplía sin tocar código con la variable `PAYMENT_ACCESS_EXTRA_HOSTS` (lista separada por comas, validada).

## 3. `ready:true` nunca es artificial
`paymentAccessStatus().ready` solo es verdadero si el **router** confirmó por el canal autenticado (`/sync/ack`, con token) que, tras **verificar su propia configuración real**, todo está en orden, y la confirmación tiene menos de 3 minutos. El router verifica: puente y hotspot activos, sin FastTrack, sin IPv6 global en el puente, perfil `royota-checkout` con sus atributos, salto de filtro y de mangle únicos/activos/primeros, cadena destino con el número exacto de reglas y la regla final con el hash. Si cualquier cosa se rompe → `configuration`/`fasttrack`/`ipv6` y **no se concede cortesía** (el portal responde 503 y ofrece pagar en caseta). Si el router deja de confirmar, el estado caduca solo.

## 4. Pruebas realizadas (laboratorio, RouterOS CHR 7.25.1 + emulador de Firestore)
- `scripts/test-acceso-pago-chr.cjs` (dos CHR: router + «teléfono»): instalación con confirmación real y **configuración existente idéntica** (fotografía antes/después); idempotencia y cambio de lista; con cortesía pasan portal, Wompi API y checkout; **bloqueados** YouTube, Facebook, TikTok, Google, Wikipedia, descargas grandes, HTTP 80 e ICMP; la cortesía termina a los 3 min y se corta el acceso a Wompi; una ficha normal conserva internet completo; romper la configuración (filtro apagado, regla borrada, FastTrack) → no listo; reversión deja el router idéntico y **conserva las fichas**.
- `scripts/test-acceso-pago-sync-chr.cjs` (servidor real + script de SYNC real del router por TLS): sin armar no se instala nada; armar → instalación y `ready:true` en el siguiente ciclo (≈6 s en laboratorio); verificación periódica sin duplicar reglas; configuración rota → `ready:false`; reparación idempotente; SYNC detenido → caduca; reversión por SYNC → `removed`.
- `scripts/test-cortesia-antiabuso.cjs`: sin `ready` no hay cortesía; 8 solicitudes simultáneas con IP distintas → un solo pase y un solo intento; máximo 2 por equipo y día aunque cambien IP, mayúsculas o guiones de la MAC; MAC ajena/vacía/inválida, referencia falsa e inyección → rechazadas; límites enviados en el cuerpo se ignoran; órdenes aprobadas/rechazadas/de otro día no reciben cortesía; **pago aprobado después de vencer la cortesía → 1 ficha, 1 venta, estado consultable, entrega por portal y por WhatsApp**.
- Regresiones: `test-cortesia-pago`, `test-whatsapp-ficha`, `test-wompi-controlada`.

### Android / iPhone
El laboratorio no tiene teléfonos reales: se validó la **capa de red** (lo que un teléfono genera: DNS, TLS con SNI, HTTP). Pendiente en sitio (físico): abrir el portal con Android y con iPhone sin datos móviles y completar un pago de prueba. Comportamiento esperado: los sistemas hacen sondeos de «portal cautivo» por HTTP 80 que quedan bloqueados, por lo que el teléfono puede mostrar «sin internet»; el portal y Wompi siguen abriendo por HTTPS. iOS/Android con «DNS privado»/ECH pueden ocultar el nombre y no pasar (en ese caso se paga en caseta).

## 5. Riesgos residuales (aceptados y acotados)
- Suplantar el nombre (SNI) hacia una IP arbitraria del puerto 443: acotado por 2 Mbps, 8 minutos, 120 MB y 2 intentos/día.
- La cobertura de bancos/3-D Secure es de mejor esfuerzo: se amplía con `PAYMENT_ACCESS_EXTRA_HOSTS`.
- 8 minutos pueden quedar cortos para PSE/3DS lentos. Se amplían con `CHECKOUT_TTL_MS` (enlace de pago y corte en el router); `trial_duration_minutes` por sí solo no los alarga. Un pago iniciado antes del vencimiento **no se pierde**: el webhook de Wompi crea la ficha y la entrega aunque la cortesía haya vencido.
- Suplantación de MAC conocida: el límite diario por equipo puede agotarse a un tercero (negación), no da acceso adicional.

## 6. Instalación remota por Cloud SYNC (NO ejecutar sin autorización expresa)
Variables nuevas (Render, solo cuando se autorice): `ENABLE_PAYMENT_ACCESS_INSTALL=true`; después, para la verificación periódica, `ENABLE_PAYMENT_ACCESS_PROBE=true`. No usa `ENABLE_ROUTER_INFRA_CHANGES`.

Antes: ventana de baja afluencia, confirmar que el script de SYNC del router tenga permisos de escritura de archivos (en el laboratorio fue necesaria la política `ftp` además de `read,write,test`; verificar la política del script real **antes** de armar — es una consulta de solo lectura).

Pasos:
1. Publicar el código (autorizado aparte) y definir `ENABLE_PAYMENT_ACCESS_INSTALL=true` (reinicio de Render).
2. Superadmin: `POST /api/mikrotik/payment-access/arm`. El servidor entrega el script de instalación en los siguientes ciclos de SYNC (reenvío cada 60 s, máximo 10 intentos) hasta que el router confirme.
3. El router verifica su configuración y confirma por `/sync/ack`. Resultado esperado en `GET /api/vouchers/trial/access`: `ready:true`, `state:"ready"`.
4. Definir `ENABLE_PAYMENT_ACCESS_PROBE=true` para que el router refresque la confirmación (cada ≤ 3 min). Sin refresco, `ready` caduca solo.
5. Prueba física con Android e iPhone sin datos móviles.

## 7. Reversión específica
`POST /api/mikrotik/payment-access/rollback` (superadmin): el router elimina **solo** objetos ROYOTA (saltos, cadenas a/b de filtro y mangle, usuarios/sesiones/cookies de cortesía y el perfil si no se usa) y confirma `removed`. No toca fichas, ventas, sesiones normales, DHCP, rutas, NAT, interfaces ni puntos de acceso. Alternativa inmediata sin router: quitar `ENABLE_PAYMENT_ACCESS_INSTALL` (el portal vuelve a ofrecer solo pago en caseta porque `ready` caduca).
