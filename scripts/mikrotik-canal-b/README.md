# Canal B de recuperacion ROYOTA (prototipo, probado solo en laboratorio)

Canal alternativo y gratuito que NO sustituye al Cloud SYNC (canal A). El router descarga por HTTPS UNA linea firmada
desde GitHub Pages y, si la firma y el id son validos, ejecuta una accion de una lista cerrada. Nunca importa ni ejecuta el archivo descargado.

Orden (archivo `docs/recovery/cmd.rsc`, una sola linea):

    # ROYOTA-RECOVERY id=<n> acc=<accion> sig=<sha512 hex>

- `sig = sha512( secreto | id | acc | secreto )` (RouterOS 7.25.1 NO tiene sha256 en `:convert`; solo md5 y sha512).
- Acciones: `informar`, `reparar-sync`, `reiniciar-script-sync`. Cualquier otra firmada se ignora (consume el id).
- Anti-repeticion: el router guarda el ultimo id (script `royota-canal-b-id`); solo acepta id estrictamente mayor.

## Archivos
- `royota-canal-b.src.rsc`: codigo del script del router (plantilla).
- `instalar.cjs`: genera el `.rsc` de instalacion (lee el secreto de `ROYOTA_CB_SECRET`; escribe fuera del repo).
- `firmar.cjs`: firma ordenes en el PC (secreto solo por variable de entorno).
- `prueba-lab.cjs`: pruebas contra el CHR de laboratorio. `ultimo-resultado.txt`: ultima corrida.

## 1. Preparar el secreto (en el PC, nunca en el repo)
    node scripts/mikrotik-canal-b/firmar.cjs --nuevo-secreto      # imprime 64 hex; guardelo en su gestor de claves
    export ROYOTA_CB_SECRET=<ese valor>                            # solo en esa terminal (PowerShell: $env:ROYOTA_CB_SECRET="...")

## 2. Instalar en el router (primero DESHABILITADO)
    node scripts/mikrotik-canal-b/instalar.cjs --url https://royota.dctelematica.com/recovery/cmd.rsc --intervalo 10m
    # opcional: --latido https://hc-ping.com/<uuid>   (URL https sin parametros)
Escribe `%TEMP%\royota-canal-b-instalar.rsc` (contiene el secreto). Subalo por Winbox (Files) y en el terminal del router:

    /import file-name=royota-canal-b-instalar.rsc
    /file remove royota-canal-b-instalar.rsc
    /system scheduler print where name=royota-canal-b      ;# debe decir disabled=yes

Borre tambien el `.rsc` del PC. El instalador copia ahora mismo `sync-cloud-vouchers` y la politica del scheduler A como respaldo
(`royota-canal-b-respaldo-sync` / `-respaldo-sched`). Si cambia el script A, vuelva a instalar (o actualice el respaldo:
`/system script set royota-canal-b-respaldo-sync source=[/system script get sync-cloud-vouchers source]`).

## 3. Probar SIN riesgo en el router real
1. Verifique la confianza TLS desde el router (no cambia nada):
   `/tool fetch url=https://royota.dctelematica.com/ check-certificate=yes output=user as-value`  -> debe dar `code=200`.
2. Publique una orden `informar`: `node scripts/mikrotik-canal-b/firmar.cjs --acc informar --out docs/recovery/cmd.rsc`, commit y push (GitHub Pages tarda 1-10 min).
3. Con el scheduler B aun DESHABILITADO, ejecute a mano: `/system script run royota-canal-b` y revise `/log print where message~"ROYOTA-CB"`;
   debe decir `orden <id> ejecutada: informar`. Compruebe que `cloud-sync-scheduler` sigue igual (`/system scheduler print`).
4. Solo cuando eso funcione: `/system scheduler enable royota-canal-b`.
5. Pruebe `reparar-sync` primero en horario tranquilo (con el sync funcionando es inocuo: solo reasegura script y scheduler).

## 4. Usar
    node scripts/mikrotik-canal-b/firmar.cjs --acc reparar-sync --out docs/recovery/cmd.rsc    # id = epoch en segundos (siempre creciente)
Commit y push de `docs/recovery/cmd.rsc`. El router la lee en el siguiente ciclo (hasta intervalo + cache de Pages, ~20 min).

## 5. Rotar el secreto
Genere uno nuevo (paso 1) y en el router: `/system script set royota-canal-b-secreto source="<nuevo>"`.
Las ordenes firmadas con el secreto viejo dejan de valer. No use un id mayor que el epoch actual (si firma un id futuro,
el contador queda por delante y las ordenes nuevas se rechazan hasta superarlo; remedio: `/system script set royota-canal-b-id source="0"`).

## 6. Desinstalar
    /system scheduler remove [find name=royota-canal-b]
    /system script remove [find name~"^royota-canal-b"]
