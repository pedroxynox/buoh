# Evidencia de F2.5b: mercados reales

Evidencia del PR 8 de [ADR-0021](../arquitectura/adr/0021-mercados-reales-y-fuentes-de-investigacion.md) §9 para `F2-MARKET-001` ([plan de Fase 2](../plan/fase-2-laboratorio-y-bot-shadow.md)): lo capturado, lo descargado, la memoria, el espacio y el costo, medidos en producción. Con ella, F2.5b está hecho, con las comprobaciones que dejó para después («Las comprobaciones del 2026-12-14» y «Las lecturas sin la verificación»), como eligió el propietario el 2026-12-03 ([decisiones vigentes](../gobierno/decisiones-vigentes.md), «F2.5b con comprobaciones pendientes» y «Lecturas de R2 por encima de lo estimado»).

Este documento no trae secretos, IDs de cuenta ni precios.

## Cómo se midió

- **El agente**, con su acceso de solo lectura ([runbook de ingesta](runbook-ingesta-de-datos.md), «Acceso del agente»): el rol `buoh_agente`, con verificación del certificado y del nombre del servidor, en transacciones de solo lectura, y el token `agente`. Leyó el 2026-12-03, de las 07:58 a las 11:00 UTC, `buoh_datasets`, los informes de `buoh-operaciones` (`operations_reports`), los segmentos cerrados, el índice de los source events y el registro operativo (`operational_incidents`) de los logs del oro, de R_100 y de los lotes y, con el token, los `HistoryRecoveryResult` del 2026-11-30 y los `trading_times` que guardó la secuencia `lotes_horarios`. Las cifras de los datasets son de su manifiesto. En cada lectura, la única sesión de `buoh_agente` era la suya.
- **El propietario** mandó el 2026-12-03, entre las 10:10 y las 10:30 UTC, capturas de Cloudflare (el resumen de R2 de la cuenta y el de `buoh-captura`) y de Render (la facturación de noviembre y **Metrics** de `buoh-ingesta` de los últimos 7 días). El agente las leyó a ojo. Son imágenes de la conversación, no archivos del repositorio.
- **El propietario** mandó el 2026-12-18, hacia las 19:55 UTC, capturas de **Métricas** de Cloudflare de los últimos 7 días, en hora GMT-3: las de `buoh-captura` y `buoh-investigacion`, con sus operaciones por hora, y la del ancho de banda de la cuenta, que no da operaciones. El agente también las leyó a ojo.

## Lo capturado: el oro en vivo

Desde su primer tick, el 2026-11-25 a las 05:09:43 UTC ([runbook](runbook-ingesta-de-datos.md), «El oro (PR 3 de ADR-0021)»), hasta las 10:45 del 2026-12-03:

- **Los logs.** El log 1, cortado el 2026-11-30, tiene 747 segmentos y 198 646 eventos, con 151 conexiones, también las que no capturaron nada antes del arreglo del catálogo del 2026-11-25. El log 2, el activo, tenía 960 segmentos cerrados y 238 conexiones. El log 3 está preparado y sin escrituras.
- **La publicación** se puso al día el 2026-12-03 a las 10:21 UTC, cuando el paso 6 ya no tenía nada pendiente del oro (`nothing_due`). A las 10:45 tenía 47 datasets con 478 016 ticks, del segmento 0 del log 1 al 955 del log 2, seguidos. Cada uno pasó la verificación en los dos modos. Lo que falta del log 2 espera a cerrar su dataset, en su techo (ADR-0021 §2). La publicación de las 08:57 terminó con `child_timeout` y la ejecución siguiente la repitió; ningún log quedó detenido ni con `publication_behind`. Un dataset, del 497 al 548 del log 2, termina con continuidad pendiente del oro (`clean: false`).
- **Las incidencias de los datasets del oro:** 632 `duplicate_exact`, 285 `connection_lost`, 36 `invalid_source_frame` (`source_error_response`), 4 `delivery_delayed` y 1 `event_gap_unresolved`.

**La salud**, de los informes de `buoh-operaciones` de los 7 días desde el 2026-11-26 a las 10:00, explicada con el horario guardado de cada día (ADR-0021 §2, «Silencio»):

- el viernes 2026-11-27, Deriv cerró el oro a las 19:45 («Closes early»), y el sábado y el domingo no cotizó. Los informes del oro dieron `recovering` y `disconnected` desde las 20:35 de ese viernes hasta el lunes 2026-11-30 a las 00:00, sin condiciones abiertas: un corte sin pedirlo con el mercado cerrado queda pendiente hasta el primer tick. El 2026-11-26, sin horario guardado, porque los lotes empezaron el 2026-11-27, Deriv cortó la conexión del oro a las 16:30:58 (`close_code_1001`) y la suscripción siguiente respondió `MarketIsClosed`, así que dio lo mismo de las 16:31 a las 23:55;
- en el cierre diario, de 22:00 a 23:00, dio `recovering` o `paused` y `disconnected`;
- desde el 2026-11-30 a las 14:01, el oro y R_100 están `degraded`, con `event_gap_unresolved`. Las dos recuperaciones de historia del hueco de las 13:49:06 a las 13:59 de ese día volvieron `unavailable`, la de R_100 a las 14:00:55 y la del oro a las 14:01:06, así que faltan unos 10 minutos de cada símbolo. La condición sigue abierta hasta el corte del log, el 2026-12-07 (ADR-0021 §9, precisión del PR 6b). `data:health` dio a las 10:43 del 2026-12-03, en los dos, `degraded`, `connected` y salida 1;
- los `paused` con `persistence_unavailable` del 2026-12-01 y el 2026-12-02 son escrituras en R2 que fallaron. El log 2 del oro tiene 116 incidencias `persistence_unavailable` del 2026-12-01 al 2026-12-03, 114 de ellas en `raw_object_write`, y solo algunas coincidieron con un informe `paused`: la de las 05:41:10 del 2026-12-01 (`InternalError`), con el de las 05:41:24; la de las 13:16:48 del 2026-12-02 (`ServiceUnavailable`), con el de las 13:17:00; y las de los fallos del 2026-12-01 a las 23:16 al 2026-12-02 a las 03:47 que registra la descripción del [PR #189](https://github.com/pedroxynox/buoh/pull/189), con los del oro de las 23:51 a las 00:21; en el log 6 de R_100, las de esa noche, con sus `paused` de las 23:16 a las 00:41.

## Lo capturado: los lotes

Desde el 2026-11-27 a las 04:40 UTC ([runbook](runbook-ingesta-de-datos.md), «Los lotes (PR 5f de ADR-0021)»):

| Secuencia | Datasets | Contenido | Verificados en los dos modos |
|---|---|---|---|
| `lotes_cotizaciones` | 50 | 25 110 cotizaciones | 50 |
| `lotes_velas` | 6 | 43 875 velas, del 2026-11-26 al 2026-12-01 | 6 |
| `lotes_horarios` | 1 | 48 horarios y 24 ofertas | 1 |

- **Las cotizaciones** guardaron 6048 respuestas los días enteros sin fallos, el 2026-11-28 y el 2026-11-29 (las 126 de cada media hora), 5890 el 2026-11-30, 5542 el 2026-12-01 y 5901 el 2026-12-02. Sus datasets tienen 9635 `invalid_source_frame` (`source_error_response`), las respuestas de error de Deriv, como los sube/baja que no ofrece cerca de su cierre diario (ADR-0021 §9, precisión del PR 5a), y 1845 `contract_rejected`. Las velas tienen 2 `candle_missing`.
- **Los fallos del paso de los lotes.** De los 1798 informes `batch` desde el 2026-11-26 a las 10:40, 111 terminaron `failed`. 85 fueron `download_status`: la descarga de los esquemas de la release, que el paso hace en cada ejecución, respondió con un estado de error en 85 de los 270 informes `batch` del 2026-11-30 a las 20:00 al 2026-12-01 a las 18:30, el primero a las 20:21 y el último a las 18:26. Los otros 26 fueron `persistence_failed`, escrituras en R2 que fallaron, el 2026-11-30 a las 13:32, el 2026-12-01 de las 21:42 a las 23:57 y el 2026-12-02 de las 00:04 a las 03:47. Lo que una ejecución no pide lo pide la siguiente de la misma vuelta, y lo que no se pide antes de que la vuelta cambie se pierde ([runbook](runbook-ingesta-de-datos.md), «Lotes (`batch`)», «Las vueltas»): de ahí las cotizaciones que faltan esos días.

## Lo descargado: la historia

La descargó y publicó `buoh-historia` del 2026-11-27 a las 22:18 al 2026-11-29 a las 09:37 UTC ([runbook](runbook-ingesta-de-datos.md), «La historia en producción (PR 6e de ADR-0021)»). Deriv guarda 365 días (ADR-0021 §9, precisiones de los PR 6a y 6e), así que empieza el 2025-11-28 en los ticks y el 2025-11-29 en las velas:

| Secuencia | Datasets | Contenido | Hasta | Incidencias | Verificados en los dos modos |
|---|---|---|---|---|---|
| `lotes_historia_r_100` | 1353 | 14 601 623 ticks | 2026-11-01 00:06:06, su último tick antes del primero de la captura, el de las 00:06:08 | 51 `tick_gap` | 534 |
| `lotes_historia_frxxauusd` | 2174 | 20 466 002 ticks | 2026-11-25 05:09:42, su último tick antes del primero de la captura, el de las 05:09:43 | 89 `tick_gap` | 801 |
| `lotes_historia_velas` | 362 | 2 805 009 velas de los siete mercados y 2527 horarios | 2026-11-25 | 392 `candle_missing` y 1 `invalid_source_frame` | 133 |

Ninguna verificación de ningún dataset ha fallado. El paso 7 verifica unos 275 datasets de las historias al día, detrás de los de las demás secuencias (ADR-0020 §8, punto 7), así que los 2421 que faltaban a las 10:45 del 2026-12-03 terminan hacia el 2026-12-12 (estimación).

## La memoria

- **`buoh-ingesta`**, con las dos sesiones, en **Metrics** de los últimos 7 días: unos 100 MB, por debajo de la línea de 200 MB en todo el gráfico, con una instancia, así que queda por debajo de los 256 MB de ADR-0021 §1. La CPU, cerca de 0 de 0,5.
- **`buoh-operaciones`**, con el paso `memory`, en sus 2017 ejecuciones desde el 2026-11-26 a las 10:40: el proceso principal más su hijo más grande sumaron como mucho 309,0 MB, a las 08:07:42 del 2026-12-03, por debajo de los 384 MB de las decisiones vigentes («Memoria medida de `buoh-operaciones`»). Un hijo quedó sin medida (`null`): el `datasets:publish` que el plazo cortó a las 08:57 de ese día.
- **`buoh-historia`**: como mucho unos 230 MB de los 512 MB del Starter ([runbook](runbook-ingesta-de-datos.md), «Quitar `buoh-historia`»).

## El espacio

- **PostgreSQL:** 672 052 927 bytes (`pg_database_size`) a las 10:45 del 2026-12-03, por debajo de los 3 GB de ADR-0021 §6. Los logs de R_100 ocupan 442,7 MB; los del oro, 141,7 MB; `buoh_datasets`, 30,4 MB; las historias, 21,5 MB; y los demás lotes, 14,8 MB.
- **R2:** `buoh-captura` mide 5,27 GB, por debajo de los 8 GB en que se revisa lo que se guarda (ADR-0020 §6) y de los 10 GB gratuitos. ADR-0021 §6 estimaba que pasaría de 8 GB el mes de la descarga.

## El costo

| Recurso | Lo que mostraron las capturas | Al mes (cálculo) | Estimación de ADR-0021 §6 |
|---|---|---|---|
| R2, clase A | 466 410 en la cuenta desde el 2026-11-30; 312 570 en `buoh-captura` del 2026-12-01 al 2026-12-03 | unos 3,5 millones, con el oro cerrado los fines de semana y el 25 de diciembre: R2 cobra 3, unos 13,50 USD | unos 3,45 millones, 13,50 USD |
| R2, clase B | 1,6 millones en la cuenta desde el 2026-11-30; 1,07 millones en `buoh-captura` del 2026-12-01 al 2026-12-03 | de 13,5 a 14,5 millones: R2 cobra de 4 a 5 millones por encima de los 10 gratuitos, de 1,44 a 1,80 USD | unos 12 millones, 0,72 USD |
| R2, espacio | 5,27 GB | dentro de los 10 GB gratuitos, 0 USD | — |
| Tráfico de salida de `buoh-ingesta` | 1,16 GB en diciembre; unos 20 MB por hora con el oro abierto y unos 7 MB, solo R_100, con el oro cerrado | unos 12 GB, unos 7 de ellos del oro | el oro, unos 11 GB más |
| Render, noviembre | `buoh-ingesta`, 7,00 USD; `buoh-postgres`, 6,54; `buoh-api`, 6,35; `buoh-operaciones`, 1,32; y `buoh-historia`, 0,44, una sola vez. El tráfico de salida de la cuenta, 8 GB facturables, 1,20 USD, también de servicios que no son de buoh | — | `buoh-historia`, menos de 1 USD |

La clase A, las escrituras, es la que estimaba ADR-0021 §6. La clase B pasa de lo estimado en hasta unos 1,10 USD al mes, que el propietario aceptó el 2026-12-03 ([decisiones vigentes](../gobierno/decisiones-vigentes.md), «Lecturas de R2 por encima de lo estimado»). En parte es la verificación de las historias, que termina hacia el 2026-12-12. Con eso, lo que corre hoy cuesta unos 40 USD al mes (cálculo con lo medido): en Render, 7 de `buoh-ingesta`, 7 de `buoh-api`, 7,50 de `buoh-postgres` con 5 GB, 1,32 de `buoh-operaciones` y unos 2 de tráfico de salida, y en R2, unos 15, dentro de los unos 59,60 USD aprobados para la Fase 2, que cuentan también el VPS y el motor `shadow`, que todavía no existen (plan de Fase 2, §11).

## Las comprobaciones del 2026-12-14

El agente las hizo en la base del VPS de producción, por SSH, como `postgres` y en transacciones de solo lectura, el 2026-12-14 de las 02:15 a las 02:16 UTC ([runbook de producción en el VPS](runbook-produccion-en-vps.md), «El acceso del agente por SSH»). Desde la mudanza, la base de Render solo cambió en `buoh_api`, hasta hacia las 02:33, cuando el propietario suspendió `buoh-api` en Render ([evidencia de la mudanza](evidencia-de-la-mudanza.md), «Después de la ventana»).

- **El perfil del log 4 del oro.** `buoh_frxxauusd_log_000004.log_quality_profile` tiene su fila, `deriv_options-publication-v1-frxXAUUSD`, asignada el 2026-12-07 a las 00:01:52.092, con el corte de ese lunes ([runbook](runbook-ingesta-de-datos.md), «Los umbrales y la publicación (PR 7 de ADR-0021 §9)»). Una lectura de la base de Render del 2026-12-07 a las 18:08 UTC ya la había encontrado; llegó como pendiente de registrar de una sesión anterior.
- **La verificación de las historias** terminó sin fallos. Cada dataset de las tres secuencias pasó en los dos modos (`verify-only` y `recompute`), y la última verificación es del 2026-12-12 a las 10:31:31:

| Secuencia | Datasets | Pasaron en los dos modos | Su última verificación |
|---|---|---|---|
| `lotes_historia_r_100` | 1353 | 1353 | 2026-12-11 19:36:41 |
| `lotes_historia_frxxauusd` | 2174 | 2174 | 2026-12-12 10:31:31 |
| `lotes_historia_velas` | 362 | 362 | 2026-12-12 10:26:07 |

  `buoh_datasets.dataset_verifications` no tiene ninguna verificación `failed` ni `incomplete`, de ninguna secuencia. Las demás secuencias también tienen cada dataset verificado en los dos modos: R_100, 172; el oro, 98; `lotes_cotizaciones`, 135; `lotes_velas`, 17; y `lotes_horarios`, 3.

## Las lecturas sin la verificación

Medidas en las capturas del 2026-12-18 («Cómo se midió»), para comprobar que las lecturas de clase B de R2 sin la verificación de las historias no pasan de lo que aceptó el propietario ([decisiones vigentes](../gobierno/decisiones-vigentes.md), «Lecturas de R2 por encima de lo estimado»). Las registra el PR 4b de [ADR-0027](../arquitectura/adr/0027-panel-del-motor.md) §9, la medición del costo del panel.

| Bucket | En los 7 días | Al mes (cálculo, × 31 / 7) |
|---|---|---|
| `buoh-captura`, clase A | 788 350 | unos 3,5 millones |
| `buoh-captura`, clase B | 2,69 millones | unos 11,9 millones |
| `buoh-investigacion`, clase A | 10 940 | unos 48 000 |
| `buoh-investigacion`, clase B | 7530 | unos 33 000 |

Los 7 días acaban con la captura, el 2026-12-18 hacia las 19:55 UTC, y empiezan, según cuente Cloudflare «Últimos 7 días», el 2026-12-11 a esa hora o el 2026-12-12 a las 03:00 UTC: unos cinco días laborables, entre ellos los enteros del 2026-12-14 al 2026-12-17, y un fin de semana, como la mezcla de un mes. Con cualquiera de los dos principios, la semana cuenta también de unas 7,5 a 14,5 horas del final de la verificación, que terminó el 2026-12-12 a las 10:31 UTC («Las comprobaciones del 2026-12-14»), así que lo medido es un techo de las lecturas sin ella. De las de clase B de `buoh-captura`, 14 426 son del agente, el 2026-12-17 hacia las 02:00 UTC: los manifiestos de 3680 datasets de los lotes, 3 de ellos dos veces, y los horarios de 3530, con su cabecera y su objeto. Sin ellas, son unos 11,85 millones al mes.

Con los dos buckets, la clase B queda, como mucho, en unos 11,9 millones al mes, por debajo de los 13,5 a 14,5 millones de «El costo»: la cuenta pagaría 2 millones por encima de los 10 gratuitos, unos 0,72 USD, y no de 1,44 a 1,80. No pasa de lo aceptado, así que no hay nada que volver a preguntar. La clase A, unos 3,5 millones, sigue en lo estimado.

## Límites

- **Las capturas** se leyeron a ojo. No consta en qué hora cuentan los días los paneles de Cloudflare del 2026-12-03, ni si el resumen de la cuenta incluía algo más que `buoh-captura`, entonces el único bucket. Las del 2026-12-18 no dan cuánto hizo cada día, solo el total de los 7 días, así que no separan las horas del final de la verificación («Las lecturas sin la verificación»). Tampoco miden `buoh-copias`, el bucket de las copias de la base desde la mudanza ([ADR-0028](../arquitectura/adr/0028-produccion-en-un-vps-de-ovhcloud.md) §9), que ADR-0028 estima en unas decenas de miles de escrituras al mes. El tráfico de salida de noviembre de Render es de toda la cuenta.
- **Los errores de R2** de esas capturas no se investigaron: en `buoh-captura`, 441 respuestas con error en los 7 días, 418 de ellas `409 Conflict` y 16 `503 Service Unavailable`; en `buoh-investigacion`, 7, todas `409 Conflict`.
- **Las cifras al mes** de «El costo» son cálculos con los días laborables del 2026-11-30 al 2026-12-03; las de «Las lecturas sin la verificación», con la semana entera, × 31 / 7. Diciembre tiene 8 días de fin de semana, en los que el oro no cotiza, y 23 laborables, uno de ellos el 25, que el horario guardado de `lotes_horarios` anuncia como fiesta («Christmas Day»): se supone cerrado, como el 2025-12-25, que no tuvo ticks del oro (ADR-0021 §9, precisión del PR 6b).
- **La salud** se guarda cada 5 minutos, así que lo que dura menos puede no caer en ningún informe. Los informes `paused` y `disconnected` del oro fuera del cierre, como los 23 del 2026-11-26 de las 13:21 a las 16:16, no se investigaron uno por uno.
