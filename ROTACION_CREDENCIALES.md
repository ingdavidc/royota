# Rotación segura de credenciales ROYOTA (preparada en laboratorio, NO ejecutada)

Regla: una credencial a la vez, con el router comunicándose todo el tiempo. Nunca pegar secretos en chats ni en el repositorio.
Cada paso en producción requiere autorización expresa del propietario y se hace fuera de la hora de mayor afluencia.

## 1. Token de Cloud SYNC (el más delicado: el router está a 50 km)
**ADVERTENCIA (7 dic): NO usar la orden `fijar-token` publicada en GitHub Pages: el token nuevo iria en texto claro en un archivo publico. El paso 2 de abajo queda SUSPENDIDO hasta tener otra via (entrega por SYNC ya con TLS).**
Probado: `scripts/test-rotacion-token-sync.cjs`. El servidor acepta DOS tokens a la vez.
1. En Render agregar `MIKROTIK_SYNC_TOKEN_NEXT` = token nuevo (≥32 caracteres, aleatorio). Guardar (reinicia el servicio una vez).
2. El router sigue funcionando con el token viejo. Cambiar el token en el router con el Canal B (orden firmada `fijar-token`: cambia el script SYNC, su respaldo y las copias de la migración TLS en un solo paso, sin depender de Render) (La vista previa `/api/mikrotik/sync/migration-preview` NO entrega nada al router.)
3. Confirmar en el panel que el router reporta con el token nuevo (pulso reciente y ACK sin errores).
4. En Render: `MIKROTIK_SYNC_TOKEN` = token nuevo y borrar `MIKROTIK_SYNC_TOKEN_NEXT`. Guardar. El token viejo queda revocado.
5. Firmar `refrescar-respaldo` (Canal B) y comprobar `CB_TOKEN_COINCIDE=1` y `CB_RESPALDO_OK=1` en el diagnóstico: el respaldo del SYNC queda sin token (usa un marcador) y la recuperación sigue funcionando con el token nuevo.
No hacer el paso 4 antes de confirmar el paso 3.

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
