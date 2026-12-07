# Asistente de instalación ROYOTA (local)

Qué es: una herramienta de línea de comandos para instalar por etapas, con comprobaciones de seguridad. **Está desarmada por defecto**:
sin `--ejecutar` solo lee y le muestra lo que haría. No trae ninguna contraseña ni llave. No publica en GitHub ni toca Render por sí sola.

## Requisitos
- Node.js 18 o superior (ya instalado en este equipo). Sin instalar nada más.
- Usuario y clave del panel de ROYOTA (superadmin). Se piden por teclado (la clave no se ve al escribirla) o se leen de
  las variables `ROYOTA_USUARIO` y `ROYOTA_CLAVE` de esa misma ventana. No las guarde en archivos.

## Uso (desde la carpeta del repositorio)
```
node scripts/asistente/royota-asistente.cjs ayuda
node scripts/asistente/royota-asistente.cjs preflight            (Etapa 1, solo lectura)
node scripts/asistente/royota-asistente.cjs etapa 4              (simulación: no cambia nada)
node scripts/asistente/royota-asistente.cjs etapa 4 --ejecutar   (pide escribir la frase de confirmación)
node scripts/asistente/royota-asistente.cjs revertir 5 --ejecutar
```
Orden recomendado: **1 → 3 → 2 → 5 → 4 → 6 → 7**.

## Reglas que cumple siempre
1. Cada etapa real exige que usted escriba una frase exacta (por ejemplo `CONFIRMO ETAPA 4 FILTRO DE PAGO`). Una respuesta distinta, o ninguna, cancela sin cambios.
2. Antes de armar, lee el router (diagnóstico de solo lectura) y se detiene si una condición de seguridad no se cumple (FastTrack, IPv6, Walled Garden, permisos del SYNC, Canal B activo…).
3. Después de armar, espera la confirmación (ACK) del router y la contrasta con una lectura independiente. Si falta el ACK o hay duda, **se detiene (código 3) y no repite ni revierte por su cuenta**: le dice qué indicador mira y qué opciones tiene.
4. Los interruptores `ENABLE_*` del servidor (Render → Environment) los enciende usted; el asistente le avisa cuando falta uno. Apáguelos al terminar cada etapa.
5. Todo queda anotado (sin secretos) en `%USERPROFILE%\.royota-asistente\registro.log`.

## Canal B: firmar órdenes
`node scripts/asistente/royota-asistente.cjs firmar informar` crea `%USERPROFILE%\.royota-asistente\cmd.rsc`. Copie esa línea a `docs/recovery/cmd.rsc`, haga commit y push (el asistente no publica). El router la lee en 10–20 minutos.
El secreto del Canal B está en `%USERPROFILE%\.royota-asistente\canal-b.secreto`: guárdelo también en su gestor de claves y no lo comparta.

## Códigos de salida
0 = terminó bien · 2 = confirmación/uso incorrecto (no se cambió nada) · 3 = parada de seguridad (estado a revisar) · 1 = error inesperado.
