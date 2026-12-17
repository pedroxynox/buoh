# Evidencia de F2.6b: el motor de investigación en producción

Evidencia del PR 7 de [ADR-0023](../arquitectura/adr/0023-motor-de-investigacion.md) §14 para `F2-RESEARCH-001`, `F2-SEARCH-001` y `F2-AUDIT-001` ([plan de Fase 2](../plan/fase-2-laboratorio-y-bot-shadow.md)): la primera búsqueda en producción, con sus controles, el criterio de §11, la memoria, el espacio y el costo medidos, las comprobaciones de §13 y un diagnóstico leído por el agente. El criterio de §11 no se cumple, y el 2026-12-08 el propietario eligió acelerar el código ([decisiones vigentes](../gobierno/decisiones-vigentes.md), «Velocidad del motor»). Por eso F2.6b no está hecho con esta evidencia: lo estará cuando una medición en el VPS cumpla §11 («Pendiente»).

Este documento no trae secretos, direcciones del VPS ni resultados de las candidatas.

## Cómo se midió

- **El agente**, con el token `agente-investigacion` ([runbook del motor](runbook-motor-de-investigacion.md), «El diagnóstico»): leyó el 2026-12-08, de las 13:53 a las 15:15 UTC, los estados (`research-engine-status`, con `status_rule_errors`), los puntos de control, el registro del ciclo y el diagnóstico de `estado/`, y los objetos de `temporal/` y `permanente/`. Las sondas de §13 que salen del sandbox las hizo a las 13:54 UTC.
- **El propietario** leyó el 2026-12-08 `journalctl` del VPS (el agente no entra en el VPS, ADR-0023 §8), arrancó el diagnóstico y mandó dos capturas de Cloudflare: la lista de tokens de R2 y las métricas de `buoh-investigacion`. El agente las leyó a ojo. Son imágenes de la conversación, no archivos del repositorio.

## La primera búsqueda

La de final fijo de la agenda ([decisiones vigentes](../gobierno/decisiones-vigentes.md), «Primera búsqueda del motor con final fijo»): R_100, con ticks, del 2026-02-13 al 2026-06-15, `search_id` `sha256:383cdaa5d1859ee980ce848bc74d6961dca11dea3ce2eba6b9b906415318d424`, con el motor de `5ced25d`. Empezó el 2026-12-06 a las 13:29:30.307 UTC, y su tope de 48 horas llegó el 2026-12-08 a las 13:29:30.307 UTC.

- **La serie `market`** terminó con su punto de control de las 05:24:54.682 UTC del 2026-12-08: 213 991 filas, 50 finalistas de validación y `pbo_micros` 976 845. Con una PBO mayor que 0,5 no se congela ninguna ([ADR-0025](../arquitectura/adr/0025-protocolo-estadistico.md) §4). Su etapa al azar llegó a 200 000 a las 02:47:53 UTC, la evolutiva empezó antes de las 03:50:38 UTC y la de Optuna, antes de las 04:50:39 UTC.
- **El control `shuffled`** empezó después del reinicio de las 06:45 UTC («El fallo del motor») y llevaba 20 480 filas en su punto de control de las 12:46:47.474 UTC, el último antes del tope. No termina. Su resultado va como `not_computed`, como el de todo control hasta el PR 6 de ADR-0025, y un `not_computed` no cuenta entre los últimos 20 controles que deciden si los controles fallan (ADR-0023 §6; `buoh_research/report.py`). Esta búsqueda no propone nada por su PBO, y porque los filtros de ADR-0025 §4 todavía no existen.
- **El resumen**: a las 15:15 UTC todavía no estaba en `estado/` ni en el registro del ciclo. La búsqueda solo mira su tope entre lotes, y antes del resumen calcula en Python las decisiones de sus finalistas, para su repetición ([ADR-0024](../arquitectura/adr/0024-semantica-del-backtest.md) §12, PR 5c y 5d), con la serie armada otra vez: el disco del VPS bajó de 45 176 864 768 bytes a las 12:46 UTC a 7 594 176 512 a las 14:12 UTC. La repetición de las 50 finalistas, con la existencia del resumen, está en la [evidencia de F2.7](evidencia-backtest-f2-7.md), el PR 7 de ADR-0024.

## El fallo del motor

Del `journalctl` del VPS que leyó el propietario: a las 06:45:16 UTC del 2026-12-08, `buoh-motor: OSError`, una excepción sin código que salió de `Engine.run`, y el estado de esa hora lleva `internal` ×1. A las 06:45:18 UTC, «Main process exited, code=exited, status=1/FAILURE» y «Failed with result 'exit-code'»; a las 06:45:48 UTC, «restart counter is at 1»; y a las 06:45:51 UTC, el arranque con `5ced25d`. `journalctl -k` de las 06:30 a las 06:50 UTC solo trae bloqueos `[UFW BLOCK]` del cortafuegos, sin ningún `oom-kill` ni error de disco.

Por la hora, pasó al armar la serie barajada por primera vez en producción. La búsqueda siguió a las 06:59 UTC desde el punto de control de las 05:24 UTC, sin perder nada calculado, y perdió cerca de 1 h 20 min. La causa no se puede saber: el motor guarda solo el código `internal`, y `OSError` no dice cuál de sus errores fue. El propietario pidió guardar el `errno` del error, sin su mensaje ([decisiones vigentes](../gobierno/decisiones-vigentes.md), «El `errno` de los errores del motor»). Desde el PR del `errno`, el agente lo pone en la línea del fallo, con su nombre ([runbook del motor](runbook-motor-de-investigacion.md), «Parar y volver a arrancar»): desde que el VPS tome esa versión, un `OSError` como este dirá su `errno`, si lo trae. Un error de otra clase que viene de un `OSError` sigue sin él.

## El disco lleno de la búsqueda del oro

La primera búsqueda del oro, `sha256:aa31da0f7b08c1d1a2dca940146a17540e047cf2d34a7f648694b67eff43bcf9`, con la versión `2b7af29`, se registró en la API el 2026-12-15 a las 23:09:30 UTC y empezó a las 23:10:49 UTC. Del `journalctl` del VPS del motor que leyó el propietario: a las 14:46:18 UTC del 2026-12-16, `buoh-motor: OSError (errno 28 ENOSPC)`; a las 14:46:20 UTC, la salida con `status=1/FAILURE`, con «6G memory peak»; y a las 14:55:10 UTC, «restart counter is at 7» y el arranque otra vez con `2b7af29`.

Lo leyó el agente en las notas de cada minuto (`estado/notas/`) y en el registro del ciclo, en `buoh-investigacion`, el 2026-12-17 hacia las 01:20 UTC:

- **Ninguna candidata medida.** Cada serie de la búsqueda tenía 0 de sus 214 000 candidatas, `candidates_per_hour` 0 en cada muestra de cada hora y ningún punto de control (`last_checkpoint_utc` `null`).
- **Cada arranque, lo mismo.** El registro, los datos y el estudio, unos 25 minutos, y después el primer lote al azar, de 4096 candidatas: el disco subía de unos 8,5 GB a más de 67,7 GB en unas 2 horas, hasta llenarse. El motor arrancó otra vez el 2026-12-16 hacia las 02:55, 05:08, 07:27, 09:54, 12:29, 15:04, 17:39, 20:17 y 23:10 UTC, por el registro que escribe en `estado/` al empezar cada vez. A las 01:17 UTC del 2026-12-17 el disco tenía 76 273 848 320 bytes usados de 76 878 503 936.
- **La memoria no fue la causa.** La anónima llegó a unos 2,8 GB, de un tope de 6 GiB (`memory.max_bytes` 6 442 450 944). Los «6G memory peak» del journal cuentan también la caché de las páginas de los archivos.

**La causa.** El tope de la carpeta de trabajo, `WORK_BYTES` (32 GiB), se aplicaba solo al empezar cada lote, y dentro del lote la carpeta crecía con todos los grupos que armaba ([ADR-0023](../arquitectura/adr/0023-motor-de-investigacion.md) §14, precisión del PR que no vuelve a armar los grupos del lote siguiente). La búsqueda de R_100 del 2026-12-14 cabía, con unos 59 GB de disco usado, pero el primer lote del oro necesitaba más de los unos 68 GB libres. El número de grupos del lote y lo que ocupa cada uno no se midieron. Sin un punto de control, cada arranque contaba otra vez sus 48 horas (`run_registered_search`, en `buoh_research/service.py`), así que la búsqueda no habría llegado nunca a su tope.

**El arreglo.** Lo hace el PR del tope dentro del lote (ADR-0023 §14, precisión de ese PR), con la entrada del oro con otro nombre, y así otra identidad. La versión nueva llega como cualquier otra: el actualizador la arma y la prueba en el mismo disco, y una versión que no se arma (`build_failed`) o no pasa sus pruebas (`tests_failed`) no se vuelve a intentar hasta otro commit ([ADR-0023](../arquitectura/adr/0023-motor-de-investigacion.md) §14, precisión del PR 5c). Si la arma cuando el disco está casi lleno, puede fallar: el agente lo comprueba en `last_update` de la nota de cada minuto después de la fusión.

## La velocidad: el criterio de §11

ADR-0023 §11 pide, en el VPS-2, una búsqueda de un millón de candidatas con sus dos controles en menos de 24 horas. Si el millón cuenta también los controles, son unas 41 700 candidatas por hora; si cada control tiene el mismo presupuesto que el mercado, como dice §6, son 3 millones, unas 125 000 por hora. Contado de un estado a otro:

| Tramo | Candidatas | Tiempo | Por hora |
|---|---|---|---|
| `market`, al azar, del estado de las 17:45:49 UTC del 2026-12-06 al de las 02:47:53 UTC del 2026-12-08 | 187 712 | 33,0 h | unas 5700 |
| `market` entera, del principio a su punto de control de las 05:24:54 UTC, con armar la serie | 213 991 | 39,9 h | unas 5400 |
| `shuffled`, del estado de las 09:01:02 UTC al de las 12:46:47 UTC del 2026-12-08 | 16 384 | 3,8 h | unas 4400 |

Con `market`, son unas 7 veces menos de lo que pide §11 en la primera lectura y unas 22 en la segunda; con `shuffled`, unas 10 y unas 29. `candidates_per_hour` del estado decía 8192: cuenta por lotes de 4096 lo medido desde la muestra de hace una hora o más, así que un lote de 1 h 25 min cuenta dos. La búsqueda medida no es la de §11: es R_100 con ticks, en 122 días, y §11 pide un año del oro en velas de 1 minuto, con más eventos.

La CPU estuvo casi al máximo: según systemd, el servicio consumió 6 d 9 h 36 min 58,682 s de CPU en 1 d 17 h 16 min 22,234 s, unos 3,72 de sus 4 vCores de media. Más núcleos ayudarían poco: en el PR 4c, en local, la búsqueda pasó de unas 67 000 candidatas por hora con un proceso a unas 88 000 con cuatro (`PROJECT_STATUS.md`, «Quedan abiertos de las entregas hechas»).

## La memoria

- **La memoria anónima** del servicio llegó como mucho a 3 560 316 928 bytes, en el estado de las 12:46:47 UTC del 2026-12-08, por debajo de los 5 GiB (5 368 709 120 bytes) de §11 y de `MemoryMax=6G` (6 442 450 944). El diagnóstico de las 14:12 UTC daba 3 932 028 928 bytes en `buoh-motor.service`, que cuentan también la caché de páginas (`MemoryCurrent`).
- **El máximo con la caché de páginas** llegó a `MemoryMax`: systemd lo resumió a las 06:45:18 UTC como «6G memory peak». La caché de los arrays cuenta en el cgroup, y el kernel la libera antes de matar un proceso.
- **Ningún proceso murió por memoria**: ningún estado trae el error `out_of_memory`, que el motor cuenta cuando sube `oom_kill` en `memory.events` del cgroup (`buoh_research/status.py`); `journalctl -k` no trae `oom-kill` alrededor del fallo; y en toda la búsqueda el servicio solo se reinició una vez, por el `OSError`. Los estados no ven un `oom_kill` anterior al primer estado de cada arranque, porque el motor guarda la cuenta anterior en memoria, y `journalctl -k` solo se leyó de las 06:30 a las 06:50 UTC.

## El espacio

- **El disco del VPS**: como mucho 47 329 415 168 bytes de 76 878 503 936, en el estado de las 21:00:12 UTC del 2026-12-07. Son sobre todo los archivos de los grupos en la carpeta de trabajo, que la búsqueda recorta a 32 GiB entre lotes.
- **`buoh-investigacion`**: 34,02 MB de media en las unas 22 horas de la captura, con un máximo de unos 45 MB en su gráfico. A las 13:53 UTC tenía 150 objetos en `estado/`, 5 en `temporal/` (las partes de la lista de `market`, de unos 8,8 MB) y 1 en `permanente/` (el primer informe semanal, del 2026-12-07).

## El costo

| Recurso | Lo medido | Al mes (cálculo) | Estimación de ADR-0023 §12 |
|---|---|---|---|
| El VPS-2 | R$ 54,30 al mes, que OVHcloud cobra en euros ([runbook del motor](runbook-motor-de-investigacion.md), «La primera preparación») | el mismo | 10 USD, unos R$ 59 a 63 |
| R2, clase A, en `buoh-investigacion` | 76 en las unas 22 horas de la captura | unas 2500, dentro de los millones que ya se cobran | unas 10 000 |
| R2, clase B, en `buoh-investigacion` | 481 en esas horas, unas 360 en su última hora, casi todas lecturas del agente para esta evidencia | unas 16 000 más, que se cobran porque la cuenta ya pasa de los 10 millones gratuitos ([evidencia de F2.5b](evidencia-mercados-f2-5b.md), «El costo»): menos de 0,01 USD | menos de 0,1 millones |
| R2, espacio | 34,02 MB de media | dentro de los 10 GB gratuitos, 0 USD | de 3 a 9 GB de listas |

Las listas ocupan mucho menos de lo estimado porque la búsqueda probó unas 234 000 candidatas en dos días, no de 1 a 3 millones al día. Con el código acelerado, el espacio crecerá con las candidatas.

## Las comprobaciones de §13 en producción

| Comprobación | Resultado |
|---|---|
| Borrar una clave que no existe en `buoh-investigacion` con `agente-investigacion`, desde el sandbox | 403, `AccessDenied` |
| Borrar en `buoh-captura` con `motor-lectura`, desde el diagnóstico | `capture_delete` `denied` |
| Reescribir un objeto de `permanente/` con `motor-investigacion`, desde el diagnóstico | `permanent_rewrite` `locked` (el 409 de la regla de bloqueo) |
| `GET /api/v1/investigacion/datasets` con un token inventado, con la forma de `buoh_motor_…`, desde el sandbox | 401, `unauthenticated` |
| Los permisos de los cuatro tokens, en la captura del propietario | `agente-investigacion`, `api-investigacion` y `motor-lectura`, solo lectura de objetos; `motor-investigacion`, lectura y escritura de objetos. Cada uno, solo en su bucket de ADR-0023 §7: `motor-lectura` en `buoh-captura` y los otros tres en `buoh-investigacion`. Los cuatro, emitidos el 2026-12-05 y activos |
| El criterio de §11 | no se cumple («La velocidad») |

## El diagnóstico

El de las 14:12:31.820 UTC del 2026-12-08, válido con su contrato y sus reglas: `buoh-motor.service` `active` desde las 06:45:48 UTC, con 1 reinicio; `buoh-motor-actualizar.timer` y `buoh-backtest.path`, `active`; la versión actual y la única en uso, `5ced25d…`; la última comprobación del actualizador, a las 14:04:07 UTC, `unchanged`; el disco, 7 594 176 512 de 76 878 503 936 bytes; y la memoria del VPS, 6 708 006 912 disponibles de 8 122 245 120 bytes. Cumple el punto 1 del paso 9 del runbook del motor: con el primer informe semanal en `permanente/`, la sonda de `motor-investigacion` da `locked`.

## Pendiente

- **Acelerar el código**, como eligió el propietario: los PR que lo aceleran sin cambiar ninguna decisión (los vectores de `strategy-evaluator/v1` y la paridad con `packages/strategy-sdk`). El PR de `research/python/scripts/medir_tiempos.py` midió en local dónde va el tiempo, el 2026-12-08, con la búsqueda de esta entrada de la agenda, 8192 candidatas al azar, 4 procesos y una serie sintética como la de R_100, de 4 días, con el tope de los grupos a su escala. De 1840,7 s de trabajo de los procesos, armar los grupos se llevó el 88,8 %: el anfitrión de Python, que da los eventos de uno en uno, y la lectura de la serie, el 69,4 %; pasarlos a los arrays del bucle, el 18,3 %; y los puntos de los indicadores, el 1,1 %. El bucle compilado se llevó el 9,7 %, y todo lo demás, el 1,5 %. Medir cada evento le suma tiempo a armar los grupos: sin ese desglose, se llevó el 88,2 %, y el bucle compilado, el 10,2 %. De los 229 grupos armados, 67 se volvieron a armar después de que el tope los borrara. Las cifras están en la descripción de ese PR.

  El primer PR que acelera la búsqueda abarata armar cada grupo sin cambiar sus eventos ([ADR-0023](../arquitectura/adr/0023-motor-de-investigacion.md) §14, precisión de ese PR). Con el mismo script y los mismos argumentos, en el sandbox (8 CPU), el 2026-12-08: con el código de `main`, de las 21:30 a las 21:40 UTC, 485,9 s y unas 121 400 candidatas por hora; con el del PR, de las 21:40 a las 21:47 UTC, 356,7 s y unas 165 400, un 36 % más. Armar los grupos bajó de 1626,3 s a 1138,6 s de trabajo de los procesos, un 30 % menos, y sigue siendo el 84,9 % del trabajo; el bucle compilado, con 174,7 s, el 13,0 %. Se armaron los mismos 229 grupos. Una búsqueda pequeña, con 64 candidatas al azar y 5 finalistas por serie, dio con los dos códigos las mismas listas, byte a byte, y las mismas decisiones de sus finalistas.

  Quedaban para los PR siguientes: los grupos que el tope de la carpeta de trabajo borra y se vuelven a armar, el bucle compilado y las decisiones de las finalistas. Esas decisiones las calculaba un solo proceso: en el VPS, el 2026-12-08, desde el tope de 48 horas, a las 13:29 UTC, el motor las calculaba para las 50 finalistas con un solo proceso (`Tasks: 1`, un núcleo al 100 %), antes de escribir los manifiestos de las listas y el resumen. A las 20:01 UTC todavía no existían ni el resumen ni las repeticiones; el disco iba en 20 202 676 224 bytes, sin cambios desde las 18:29 UTC; y la memoria del servicio estaba en su tope de 6 GB, que cuenta también la caché de páginas («La memoria»), con 6 706 204 672 bytes libres en el VPS. El fallo de las 06:45 UTC también fue con un pico de memoria de 6 GB (`journalctl`). Lo leyeron ese día el agente, con su token, y el propietario, en el VPS.

  El segundo PR que acelera la búsqueda reparte esas decisiones entre los procesos, por grupo y ventana, con una sola pasada por los eventos de cada grupo para todas sus finalistas ([ADR-0023](../arquitectura/adr/0023-motor-de-investigacion.md) §14, precisión de ese PR). En el sandbox, el 2026-12-08, con una búsqueda de 4 días, 512 candidatas al azar y 50 finalistas por serie, y 4 procesos: con el código de `main`, 396,6 s para las decisiones de las 50 finalistas en sus dos ventanas; con el del PR, 93,0 s, un 77 % menos, y 326,4 s con un solo proceso. Las decisiones salieron iguales, con sus partes y su hash lógico, con los dos códigos y con 1 y 4 procesos, y también las de una búsqueda con 64 candidatas al azar y 5 finalistas por serie. La búsqueda no cambia: con `scripts/medir_tiempos.py 1 1 8192 4`, 376,2 s y unas 156 800 candidatas por hora con `main`, y 352,4 s y unas 167 400 con el PR, con los mismos 229 grupos armados; la diferencia es ruido de la medición.

  El PR que acelera el bucle compilado le quita trabajo en cada evento, sin cambiar ninguna decisión ([ADR-0023](../arquitectura/adr/0023-motor-de-investigacion.md) §14, precisión de ese PR). Con el mismo script y los mismos argumentos, en el sandbox (8 CPU), el 2026-12-09: con el código de `main` de antes del PR #217 (`3d4e2bf`), de las 07:58 a las 08:06 UTC, 370,1 s y unas 159 400 candidatas por hora; con el del PR, de las 08:58 a las 09:05 UTC, 335,7 s y unas 175 700, un 10 % más. Ese 10 % queda cerca del ruido: cuatro corridas con el mismo `run_search`, la del PR #216 con su código, las dos del PR #217, con `main` y con su código, y la de `main` de este PR, tardaron de 352,4 a 376,2 s, un 7 % de diferencia. El bucle compilado bajó de 185,0 s a 73,8 s de trabajo de los procesos, un 60 % menos, y pasó del 13,4 % al 5,9 % del trabajo; armar los grupos sigue con el 67,8 %, y pasarlos a los arrays del bucle, con el 22,9 %. Se armaron los mismos 229 grupos. El bucle recorre con cada candidata todos los eventos de su serie, desde el calentamiento, y lo que ahorra es por evento, así que con los días de producción ahorraría una parte parecida de su tiempo: es una estimación del agente, sin medir. Una búsqueda pequeña, con 64 candidatas al azar y 5 finalistas por serie, dio con los dos códigos las mismas listas, byte a byte, y las mismas decisiones de sus finalistas.

  El PR que no vuelve a armar los grupos del lote siguiente aplica el tope de la carpeta de trabajo al empezar cada lote, sin borrar los grupos que ese lote usa ([ADR-0023](../arquitectura/adr/0023-motor-de-investigacion.md) §14, precisión de ese PR). Con el mismo script y los mismos argumentos, en el sandbox (8 CPU), el 2026-12-09: con el código de `main` (`3893dd9`), de las 17:07 a las 17:13 UTC, 295,0 s y unas 200 000 candidatas por hora; con el del PR, de las 17:21 a las 17:26 UTC, 239,0 s y unas 246 800, un 23 % más. Con el código del PR del bucle compilado, el mismo que el de `main` en lo que mide el script, que no cuenta las decisiones de las finalistas, la búsqueda había tardado 335,7 s, a las 08:58 UTC del mismo día: el sandbox no tarda lo mismo a todas horas, así que solo se comparan las dos corridas de este PR, hechas una tras otra. Los grupos armados bajaron de 229 a 175, para los mismos 162 distintos: los 13 que quedan son de entrenamiento del mercado, que el tope borra al empezar la validación de las finalistas y la PBO vuelve a usar. Armar los grupos bajó de 755,4 s a 594,3 s de trabajo de los procesos, y pasarlos a los arrays del bucle, de 238,4 s a 183,0 s. Una búsqueda pequeña, con 64 candidatas al azar y 5 finalistas por serie, dio con los dos códigos las mismas listas, byte a byte, y las mismas decisiones de sus finalistas. En producción, cada lote de la búsqueda volvía a armar los grupos que el tope había borrado al terminar el anterior; cuánto se ahorra allí no se midió.

  La medición en el VPS mira también la memoria de esas decisiones, que ahora calculan varios procesos: cada uno guarda como mucho la pasada de un lote, y no se midió su pico.

  Después, otra medición en el VPS con el criterio de §11, y con ella F2.6b está hecho. Si queda cerca y no llega, el agente vuelve a proponer el VPS-3.

## Límites

- **Las capturas** se leyeron a ojo, y la de las métricas cubre unas 22 horas, del 2026-12-07 hacia las 12:00 hora de Brasil al 2026-12-08 hacia las 10:00, no el mes. Las cifras al mes son cálculos con esas horas.
- **La velocidad** se cuenta con las horas de los estados, que se escriben entre lotes, cada 1 a 2 horas.
- **La memoria y el disco** se leen solo en los estados y en el diagnóstico. Lo que pasa entre dos de ellos no queda.
