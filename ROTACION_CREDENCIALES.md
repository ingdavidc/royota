# Rotación segura de credenciales ROYOTA (preparada en laboratorio, NO ejecutada)

Regla: una credencial a la vez, con el router comunicándose todo el tiempo. Nunca pegar secretos en chats ni en el repositorio.
Cada paso en producción requiere autorización expresa del propietario y se hace fuera de la hora de mayor afluencia.

## 1. Token de Cloud SYNC (el más delicado: el router está a 50 km)
**NO usar la orden `fijar-token` en GitHub Pages: el token nuevo iría en texto claro en un archivo público.**
La entrega va por el propio SYNC ya con TLS (`src/services/mikrotik-token-rotation.js`). Probado en CHR: `scripts/test-rotacion-entrega-chr.cjs`. El servidor acepta DOS tokens a la vez.
1. En Render agregar `MIKROTIK_SYNC_TOKEN_NEXT` = contenido de `%USERPROFILE%\.royota-asistente\sync-token-siguiente.txt`. Guardar.
2. Pegar `scripts/consola/royota-rotar-token.js` en la consola del panel. Arma una sola entrega, espera un pulso con el token nuevo y verifica el router, incluido el respaldo del Canal B.
3. Solo si dice `FASE 1 COMPLETA`: en Render, en un solo guardado, `MIKROTIK_SYNC_TOKEN` = token nuevo y borrar `MIKROTIK_SYNC_TOKEN_NEXT`.
4. Pegar el mismo archivo: debe decir `ROTACIÓN CERRADA`.

Si la fase 1 no confirma, NO cambiar variables: el token anterior sigue válido. Quien tuviera el token anterior podría recibir la única entrega en lugar del router; si no hay confirmación, generar otro token siguiente antes de reintentar.
Canal B de respaldo: `reiniciar-script-sync` reescribe el SYNC desde su respaldo con el token registrado en el router.

Migración TLS: es independiente de la rotación y se entrega por SYNC con `ENABLE_TLS_MIGRATION` (paso 3 de `scripts/consola/royota-instalar.js`).
Hay un token siguiente ya generado en `%USERPROFILE%.royota-asistentesync-token-siguiente.txt` (fuera del repositorio).

## 2. Wompi (llaves de producción y secreto de eventos)
Probado en laboratorio con llaves ficticias (`wompi-rotation-lab.cjs`). Las cambia el propietario en Render (`WOMPI_PROD_*`) y en el panel de Wompi; compras en curso conservan su enlace. Hacerlo sin compras activas y verificar `/api/payments/wompi/config`. El secreto de eventos nuevo debe quedar en Wompi y Render a la vez.

## 3. Cuenta de servicio de Firebase (`FIREBASE_SERVICE_ACCOUNT`)
Crear llave nueva en Firebase, actualizar Render, verificar con una consulta mínima (estado del bot / panel) y SOLO después eliminar la llave vieja en Firebase.

## 4. Sesión y panel (`JWT_SECRET`, `ADMIN_PASS`)
Cambiar `ADMIN_PASS` primero; luego `JWT_SECRET` (cierra todas las sesiones del panel; hacerlo fuera de horas de venta). Guardar el respaldo cifrado de la contraseña fuera del repositorio.

## 5. Clave del Canal B (cuando se instale)
Generarla en el PC (el asistente la crea y la guarda en `%USERPROFILE%\.royota-asistente\canal-b.secreto`) antes de instalar el canal; no reutilizar el token de SYNC. Se entrega al router por SYNC solo en memoria; para rotarla se reinstala el Canal B con un secreto nuevo (el registro anti-repetición se conserva).

## 6. Acceso especial de pruebas de Wompi
Ya retirado por el propietario (`WOMPI_CONTROLLED_TEST_KEY` eliminada).
