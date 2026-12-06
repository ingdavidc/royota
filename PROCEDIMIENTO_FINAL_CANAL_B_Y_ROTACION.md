# Procedimiento definitivo: Canal B y rotación de credenciales (NO ejecutado; requiere autorización por etapa)

Orden obligatorio: **primero el Canal B (red de seguridad), después rotar**. Un cambio a la vez; se confirma cada etapa antes de la siguiente.
Alcance de los cambios en el router: SOLO scripts y un scheduler del sistema (`royota-canal-b*`). No se tocan firewall, DHCP, rutas, interfaces, proveedor ni puntos de acceso. Todo gratuito.
Hacerlo en horario de baja afluencia, con el propietario disponible y el panel abierto (pulso del router visible).

## Antes de empezar (5 min, sin cambios)
1. Panel: router "online", pulso reciente, cola de operaciones vacía. Anotar la versión de RouterOS.
2. Exportar copia del script `sync-cloud-vouchers` (Winbox → System → Scripts) a un archivo local seguro: es el respaldo manual del canal A.
3. Tener a mano el acceso Winbox/WebFig al router (si el router está a 50 km, solo con el propietario conectado desde una red que ya lo alcance).

## Etapa 1 — Preparar en el PC (sin tocar el router)
1. `node scripts/mikrotik-canal-b/firmar.cjs --nuevo-secreto` → guardar el valor en el gestor de claves (nunca en el repo ni en chats).
2. Publicar la orden inicial `informar` (inofensiva): `node scripts/mikrotik-canal-b/firmar.cjs --acc informar --out docs/recovery/cmd.rsc`, commit y push (GitHub Pages, 1–10 min; requiere autorización de publicación). Comprobar desde el PC que `https://royota.dctelematica.com/recovery/cmd.rsc` responde 200 con UNA línea `# ROYOTA-RECOVERY ...`.
3. Generar el instalador: `ROYOTA_CB_SECRET=<secreto> node scripts/mikrotik-canal-b/instalar.cjs --url https://royota.dctelematica.com/recovery/cmd.rsc --intervalo 10m` (deshabilitado por defecto; escribe en %TEMP%).

## Etapa 2 — Instalar el Canal B DESHABILITADO (AUTORIZACIÓN 1)
1. Subir el `.rsc` por Winbox (Files) → terminal: `/import file-name=royota-canal-b-instalar.rsc` → `/file remove royota-canal-b-instalar.rsc`. Borrar también el archivo del PC.
2. Verificar: `/system scheduler print where name=royota-canal-b` debe decir `disabled=yes`; `/system scheduler print where name=cloud-sync-scheduler` igual que antes (canal A intacto, pulso del panel sigue).
3. Parada si algo cambia en el canal A: `/system scheduler remove [find name=royota-canal-b]` y `/system script remove [find name~"^royota-canal-b"]` (desinstala todo).

## Etapa 3 — Probar el Canal B sin riesgo (AUTORIZACIÓN 2)
1. Desde el router: `/tool fetch url=https://royota.dctelematica.com/ check-certificate=yes output=user as-value` → `code=200` (confirma la confianza TLS y que Cloudflare no bloquea a MikroTik). Si falla: NO continuar; usar el respaldo `raw.githubusercontent.com` (cambiar `--url`, reinstalar).
2. Ejecución manual: `/system script run royota-canal-b` y `/log print where message~"ROYOTA-CB"` → `orden <id> ejecutada: informar`. Canal A sigue igual.
3. Habilitar: `/system scheduler enable royota-canal-b`. Observar 30 min: pulso del panel normal, sin errores en el log.
4. Probar `reparar-sync` en horario tranquilo (inocuo con SYNC sano): firmar, publicar, esperar hasta ~20 min, confirmar en log.

## Etapa 4 — Rotar el token de SYNC (AUTORIZACIÓN 3) — solo con el Canal B habilitado y probado
(Prueba de laboratorio: `scripts/test-rotacion-token-sync.cjs`.)
1. Render: agregar `MIKROTIK_SYNC_TOKEN_NEXT` = token nuevo (≥32 caracteres aleatorios) → Save (un reinicio breve).
2. Cambiar el token en el script del router con la migración segura del panel (`/api/mikrotik/sync/migration-preview`, con confirmación y recuperación automática). Es el único paso de esta etapa que modifica el script del canal A: tener la copia manual del punto 2 de "Antes de empezar" y el respaldo `royota-canal-b-respaldo-sync` (actualizarlo después con el comando del README).
3. Confirmar en el panel pulso y ACK con token nuevo (≥15 min estable).
4. Render: `MIKROTIK_SYNC_TOKEN` = nuevo, borrar `..._NEXT` → Save. El viejo queda revocado.
5. Si el router queda mudo: usar Canal B `reparar-sync` / `reiniciar-script-sync` (restauran el respaldo) o Winbox.

## Etapa 5 — Resto de credenciales (AUTORIZACIÓN 4, una por una, sin tocar el router)
Ver `ROTACION_CREDENCIALES.md`: Wompi (llaves y secreto de eventos, sin compras activas), cuenta de servicio de Firebase (crear nueva → probar → eliminar la vieja), `ADMIN_PASS` y `JWT_SECRET`, secreto del Canal B (`/system script set royota-canal-b-secreto source="<nuevo>"`).

## Criterios de detención en cualquier etapa
Pulso del router ausente > 3 min, ACK fallando, errores 401/403 de SYNC, compras Wompi con errores. Acción: revertir el último paso (tabla anterior) y avisar.
