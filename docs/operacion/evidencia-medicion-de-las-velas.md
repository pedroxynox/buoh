# Evidencia de la medición de las velas (ADR-0033 §7)

Evidencia del PR 2 de [ADR-0033](../arquitectura/adr/0033-busquedas-en-velas-hasta-shadow.md) §9 para `F2-SEARCH-001` ([plan de Fase 2](../plan/fase-2-laboratorio-y-bot-shadow.md)). Recoge la medición de cuánto se parecen las velas de 1 minuto de Deriv del oro y las que arma buoh con los ticks del oro, y cuánto cambian las entradas de las finalistas en entrenamiento. Aplica también la regla de §7, «Lo que decide»: menos de la mitad de las entradas mantenidas detendría el PR 3. Se mantienen el 98,7 %, así que sigue el PR 3.

Este documento no trae secretos, direcciones del VPS, precios ni los resultados de ninguna finalista: solo recuentos, diferencias relativas, duraciones y memoria, como pide §7.

## Cómo se leyó

El agente leyó la medición el 2027-01-01, a las 16:51 UTC, con el token `agente-investigacion`, de solo lectura ([runbook del motor](runbook-motor-de-investigacion.md), «El diagnóstico»). Es el único objeto de `permanente/mediciones/velas/` de `buoh-investigacion`:

- **Su nombre:** `da257a1e1b699f851605edb3c31f52f6e7965d2050dcc5fd4a93589fba3d2dd5`. Es el SHA-256 de su contenido, y el contenido es su JCS.
- **Su contrato:** pasa `measurement_errors` de `buoh_research.candle_measurement`, sin ningún error ([contratos de dominio](../arquitectura/contratos-de-dominio.md), «La medición de las velas»).
- **Su tamaño:** 8514 bytes.
- **Quién la escribió:** la versión 1.1.0 del motor, con el commit `06c6a7b2`, la fusión del PR #315, a las 16:21:15 UTC. La medición entera tardó 3 208 410 ms, unos 53 minutos y medio.

## Qué búsquedas midió

La medición cuenta las dos búsquedas del oro en velas de la 1.1.0 con su resumen, las dos de 1 minuto del PR #314 ([ADR-0023](../arquitectura/adr/0023-motor-de-investigacion.md) §14, precisión del PR de las búsquedas del oro en velas de 1 minuto). Las dos cubren del 2025-12-26 al 2026-12-28.

| Búsqueda | Finalistas en el registro | Con su definición (medidas) |
|---|---|---|
| `oro-velas-1m-sube-baja-hasta-2026-12-28` (`sha256:d7233f3e…`) | 50 | 0 |
| `oro-velas-1m-multiplicadores-hasta-2026-12-28` (`sha256:2eca4790…`) | 50 | 29 |

- **Sube/baja, sin finalistas medidas.** Su repetición no subió ninguna definición: todos sus encargos terminaron con `internal`. La causa es el importe de Deriv con ceros finales, como confirmó el 2027-01-01 el registro de `buoh-backtest` ([decisiones vigentes](../gobierno/decisiones-vigentes.md), «La causa de los `internal` de la repetición, confirmada») ([ADR-0024](../arquitectura/adr/0024-semantica-del-backtest.md) §12, precisión del PR de las cotizaciones con ceros finales).
- **Multiplicadores, 29 de 50.** La repetición de la de multiplicadores corrió con la versión anterior a ese arreglo y subió 29. Las otras 21 no se miden.
- **Las velas.** Son las de la búsqueda medida más reciente, la de multiplicadores.
- **La decisión «A».** El propietario aceptó el 2026-12-31 que la medición contara solo finalistas de 1 minuto ([decisiones vigentes](../gobierno/decisiones-vigentes.md), «Las búsquedas del oro en velas de 1 minuto»). Las 29 son de velas de 1 minuto, 4 de `MULTUP` y 25 de `MULTDOWN`.

## Las velas

Dentro del horario de cada día. «Con pareja» es con el mismo inicio. La diferencia va en diezmilésimas del precio de Deriv.

| Temporalidad | Deriv | buoh | Con pareja | Con otra apertura, máximo, mínimo y cierre | Diferencia máxima | p99 de la diferencia |
|---|---|---|---|---|---|---|
| 1 minuto | 346 970 | 346 961 | 346 961 | 3, 3, 3 y 4 | 5,0958 (el máximo) | 0,0000 |
| 5 minutos | 69 397 | 69 396 | 69 396 | 1, 1, 1 y 1 | 9,5498 (el mínimo) | 0,0000 |
| 15 minutos | 23 102 | 23 102 | 23 102 | 0, 1, 1 y 0 | 9,5498 (el mínimo) | 0,0000 |

- **Sin pareja.** En 1 minuto, 9 de las 346 970 velas de Deriv no tienen pareja en buoh, y en 5 minutos, 1. Ninguna de buoh queda sin pareja.
- **Diferencias.** Entre las que tienen pareja, en 1 minuto solo 4 tienen otro cierre, 3 otra apertura, 3 otro máximo y 3 otro mínimo. La mayor diferencia en 1 minuto es de 5,0958 diezmilésimas, un 0,05 % del precio, y en 5 y 15 minutos, de 9,5498, un 0,1 %.
- **Incompletas.** De las velas de buoh, 158 de 1 minuto, 110 de 5 y 101 de 15 van marcadas como incompletas: las toca un hueco de los datos, y la estrategia las ve así.
- **Cuándo decide la estrategia con las velas de buoh.** Lo hace con el primer tick del intervalo siguiente al fin de cada vela. En 1 minuto, 346 655 velas se decidieron así, con una mediana de 0 ms, un p99 de 391 ms y un máximo de 59 321 ms. Otras 306 se decidieron con un tick posterior, después de un intervalo sin ticks. En 5 y 15 minutos, el p99 es de 403 y 416 ms.

## Las entradas de las finalistas, en entrenamiento

Solo en la ventana de entrenamiento, con la latencia y `cost_scale` 1 de la búsqueda. La validación no se miró (§7).

- **Entradas mantenidas.** Las 29 finalistas tienen 22 789 entradas con las velas de Deriv. De ellas, 22 488 tienen una con las velas de buoh en la vela con el mismo inicio y con el mismo lado: un **98,7 %**. `below_half` es `false`.
- **Por finalista.** La parte mantenida va del 96,6 % al 99,8 %, con una mediana del 99,1 %, y ninguna baja de la mitad.
- **Operaciones.** Con las velas de buoh hay 22 798 entradas y 22 795 operaciones liquidadas, frente a 22 789 entradas y 22 789 operaciones con las de Deriv.
- **El resultado neto.** Con las velas de buoh, el resultado neto de cada finalista difiere del de Deriv en una mediana del 8,2 %, y como mucho en un 25 %. Ninguna cambia de signo. No es evidencia de rentabilidad, porque es el entrenamiento en que se eligieron.

## El costo de armar las velas de buoh

Es el de un recorrido nuevo de los ticks del período de la búsqueda más reciente para armar sus velas de 1 minuto, en el VPS del motor:

| Días | Ticks | Duración | Memoria residente al empezar | Memoria residente más alta |
|---|---|---|---|---|
| 367 | 20 679 049 | 97 101 ms | 553 123 840 bytes (527,5 MiB) | 598 208 512 bytes (570,5 MiB) |

Armar un año de velas de 1 minuto con los ticks del oro tarda así menos de 2 minutos y sube la memoria residente unos 43 MiB sobre lo que el proceso ya tenía cargado. Esa duración entra en la estimación del PR 4 (§7, «Lo que decide»). Que lo que tarde la confirmación entera dependa sobre todo de la repetición de las finalistas en ticks, y no del armado de las velas, es lectura del agente, sin medir.

## Lo que decide

Se mantienen el 98,7 % de las entradas, no menos de la mitad, así que según §7 los PR siguen: el siguiente es el PR 3 de ADR-0033 §9, los contratos, la API y la web. No hace falta una decisión del propietario, ni la otra opción del 2026-12-30, capturar en vivo las velas de Deriv del oro.

## Límites

- **Una sola búsqueda.** La medición mide una búsqueda de multiplicadores en velas de 1 minuto. No mide sube/baja, cuya repetición no subió ninguna definición, ni las temporalidades de 5 y 15 minutos en las decisiones. Las velas sí se comparan en las tres temporalidades.
- **29 de 50 finalistas.** Las 21 que no se midieron son las que la repetición no subió. Que falten no depende de sus velas: los encargos fallaron al guardar la posición, por el importe de Deriv con ceros finales, la causa que confirmó el registro de `buoh-backtest`.
- **Se hace una vez.** La medición no se repite: el motor no mide otra vez con una medición escrita (ADR-0023 §14, precisión del PR 1b de ADR-0033).
- **Lo que no dice.** No dice nada sobre si alguna finalista gana fuera del entrenamiento. Eso lo decide la confirmación en ticks, con su registro previo (ADR-0033 §1 a §6).
