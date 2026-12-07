# Canal B de recuperación (v2) — gratuito, independiente de Render y Firebase

El router (cada 10 min) lee UNA línea firmada de `https://royota.dctelematica.com/recovery/cmd.rsc` (GitHub Pages + Cloudflare) y, si la
firma y el número de orden son válidos, ejecuta una acción de una lista cerrada. Nunca importa ni evalúa lo descargado.

**Instalación: ya NO se usa Winbox.** Se hace por Cloud SYNC con el asistente (`scripts/asistente/`, etapa 2). Esta carpeta solo conserva la
herramienta para firmar órdenes. Código del router: `src/services/mikrotik-canalb-script.js`; instalador remoto: `src/services/mikrotik-canalb.js`.
Prueba en RouterOS 7.25.1: `scripts/test-canalb-v2-chr.cjs`. Diseño y garantías: sección 0 de `INSTALACION_POR_ETAPAS.md`.

## Firmar una orden (en el PC del propietario)
    node scripts/mikrotik-canal-b/firmar.cjs --acc informar --out docs/recovery/cmd.rsc      (con ROYOTA_CB_SECRET definido)
    node scripts/mikrotik-canal-b/firmar.cjs --acc fijar-token --arg <token-nuevo> --out docs/recovery/cmd.rsc
Después, commit y push de `docs/recovery/cmd.rsc` (tarda 10–20 min en llegar al router).

## Estados y reintentos
El router guarda `id|estado|intentos` (pendiente → ejecutando → completada | fallida). Una orden fallida se reintenta con el mismo número
(máx. 3); una repetición o un número menor se ignora; un número mayor siempre se acepta (si una orden queda agotada, firme una nueva).
Comprobación independiente: el diagnóstico muestra `CB_ESTADO` (1 pendiente, 2 ejecutando, 3 completada, 4 fallida) y `CB_ULTIMO_ID`.

## Acciones
`informar` · `reparar-sync` (recrea el script y programador del SYNC desde el respaldo, con el token vigente y sus políticas) ·
`reiniciar-script-sync` (restaura siempre) · `refrescar-respaldo` · `revertir-etapa5` · `revertir-pago` · `fijar-token` (con `--arg`).

## Retirar el Canal B
Con el asistente: `revertir canalb --ejecutar`. (Si no hay SYNC: `/system scheduler remove [find name=royota-canal-b]` y `/system script remove [find name~"^royota-canal-b"]`.)
