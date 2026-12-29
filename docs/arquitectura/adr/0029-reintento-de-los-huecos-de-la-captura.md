# ADR-0029: Reintento de los huecos de la captura

- **Estado:** Aceptada
- **Fecha:** 2026-12-11
- **Ámbito:** Fase 2: la captura en vivo de `ingest` (`F2-DEPLOY-001`), para que una detención por datos degradados no dure más que el hueco (`F2-STOP-001`). Es la primera parte de «Huecos de la captura» ([decisiones vigentes](../../gobierno/decisiones-vigentes.md)); la segunda, que la captura siga recibiendo ticks mientras falla una escritura en R2, tiene su propia ADR, [ADR-0030](0030-captura-durante-un-fallo-de-r2.md). No crea directorios ni dependencias.
- **Decisores:** Propietario de buoh (arreglar los huecos de la captura, con el panel del motor, decidido el 2026-12-08, y hacerlo ya, decidido el 2026-12-11), a propuesta de la dirección técnica (lo demás).
- **Complementa:** [ADR-0015](0015-reconexion-recuperacion-y-salud-f1-5.md) §4 y «Consecuencias», [ADR-0018](0018-sistema-de-datos-en-produccion.md) §6, [ADR-0020](0020-datasets-vivos.md) §3 y §7 y [ADR-0024](0024-semantica-del-backtest.md) §5, que dejaban una recuperación agotada sin volver a intentar, y `F2-STOP-001` del [plan de Fase 2](../../plan/fase-2-laboratorio-y-bot-shadow.md), con un puntero; y la lectura de [ADR-0012](0012-catalogo-y-adaptador-publico-de-deriv.md) §1 sobre la versión del conector (§5). Respeta el dominio de la equivalencia de [ADR-0017](0017-punto-de-control-de-la-derivacion-en-vivo.md) §3 (§4).

## Resumen para el propietario

- **Qué decide.** Cuando Deriv no entrega la historia de un hueco, la captura lo vuelve a pedir más tarde: a los 5 minutos, a los 15, a la hora, a las 3 horas y después cada 6 horas, hasta el corte semanal del log.
- **Para qué.** Hoy la alarma de ese hueco dura hasta el corte semanal del log, hasta 8 días, y mientras tanto las estrategias se paran, en la investigación y, desde F2.9, en el bot. Con el reintento, la alarma se apaga en cuanto Deriv responde, y las estrategias siguen solas.
- **Lo que no hace.** Los ticks que llegan tarde quedan guardados tal como llegaron, pero no entran en los datasets: añadirlos pide otra versión de las reglas de los datos, y son pocos minutos.
- **El hueco del 2026-11-30.** No se rellena: sus logs ya están cerrados. Se podría bajar aparte, pero buoh no rellena los tramos sin ticks, y la búsqueda no lo usaría.
- **Costo.** Ninguno que se note: unas pocas peticiones a Deriv y, como mucho, unos miles de escrituras de R2 por hueco, lejos del medio millón que falta para que R2 cobre otro millón.
- **Si Deriv sigue sin responder.** Un reintento que falla no deja nada nuevo en el registro del hueco, salvo las respuestas de Deriv: así no se rompe la cuenta del estado de la captura.
- **Riesgo.** No hay llaves, permisos ni datos nuevos, y no cambia nada de dinero real.
- **Qué apruebas al fusionarla.** Todo lo de arriba y el orden de sus dos PR (§9).

## Contexto

El 2026-11-30, después de una serie de `connection_lost` que empezó a las 13:48:40 UTC, la captura pidió la historia del hueco de las 13:49:06 a las 13:59 de R_100 y del oro ([evidencia de F2.5b](../../operacion/evidencia-mercados-f2-5b.md), «Lo capturado: el oro en vivo»). Las tres veces que la pidió cada uno, con 30 s entre intentos (ADR-0015 §4), Deriv respondió con el error `RequestTimeout`: R_100 de las 13:59:44 a las 14:00:55, y el oro de las 13:59:55 a las 14:01:06. Las dos recuperaciones terminaron `unavailable` con `history_error_response`, y la condición `event_gap_unresolved` quedó abierta hasta el corte de sus logs, el 6 de R_100 y el 2 del oro. El agente lo leyó el 2026-12-11 con su acceso de solo lectura (runbook de ingesta, «Acceso del agente»): esas dos son las únicas incidencias `event_gap_unresolved` de los datasets publicados hasta ese día, y los frames de error son los del log.

Lo que hace hoy el código:

- **Una vez por hueco.** La vigilancia de huecos (`apps/market-data-worker/src/deriv/gap-watch.ts`) pide la historia como mucho una vez por conexión, y solo de una continuidad pendiente. Un `partial` o un `unavailable` borra esa continuidad (`applyHistoryRecovery`, en `packages/domain/src/derivation-rules.ts`), así que ninguna conexión posterior lo vuelve a pedir.
- **La condición dura todo el log.** Un `complete` del mismo rango la resolvería ([contratos de dominio](../contratos-de-dominio.md), «`OperationalConditionEvent`»), pero no llega nunca. La vista de cada instante recorre el log desde su segmento 0 ([ADR-0024](0024-semantica-del-backtest.md) §2), así que la ve abierta hasta el final del log, y una estrategia se detiene con ella ([ADR-0026](0026-motor-de-senales-shadow.md) §4; `_health_cause` en `research/python/buoh_research/evaluator.py`).
- **Lo que ya está escrito.** ADR-0015, «Consecuencias»: F1.5 no la vuelve a intentar después de sus reintentos. ADR-0018 §6 y ADR-0020 §7 no dejan que esa condición bloquee el corte ni el final de un dataset, porque bloquearía para siempre.

## Decisión

### 1. Qué se reintenta

Una condición `event_gap_unresolved` abierta en el log activo cuya incidencia de apertura tiene uno de los motivos que ADR-0015 §4 ya reintenta: `history_error_response`, `history_timeout` o `history_boundary_missing`. Valen para un `unavailable` y para un `partial`, porque los dos dejan el hueco sin resolver. Los demás motivos no se reintentan: `history_invalid`, `history_page_limit` y `history_boundary_mismatch` dependen de lo que Deriv guarda, y la misma petición daría la misma respuesta.

### 2. Cuándo

- **La agenda.** Desde la hora de la incidencia de apertura (`observed_at_utc`): a los 5 minutos, a los 15, a los 60, a los 180 y después cada 360. Cada reintento es una recuperación como las de ADR-0015 §4, con sus tres intentos.
- **Con una conexión suscrita.** El reintento sale en la conexión que está suscrita a ese símbolo, sea cual sea la conexión del hueco. Si su hora pasó sin conexión, o con el proceso parado, sale una sola vez en cuanto haya una, y la agenda sigue con la hora siguiente. Ningún reintento sale mientras corre otra recuperación del mismo símbolo, sea otro reintento o la de un hueco nuevo, ni mientras el símbolo tiene una continuidad pendiente, aunque su recuperación no vaya a salir, como con la alerta `history_boundary_unavailable` ([runbook de ingesta](../../operacion/runbook-ingesta-de-datos.md), «Adaptador público de Deriv»): el hueco nuevo va primero. Los reintentos vencidos de un símbolo salen de uno en uno.
- **Sin estado nuevo.** La agenda sale del estado vivo, que ya guarda cada condición abierta con su incidencia de apertura (`open_conditions` de `LiveDerivationState`, en `packages/contracts/src/live-checkpoint.ts`), y del reloj. Un proceso que arranca, como el de un despliegue, la retoma desde ese estado.
- **Hasta el corte.** La condición es de su log, y el log siguiente empieza sin ella (ADR-0018 §6). Un log deja de recibir escrituras como mucho 8 días después de la primera, salvo con `log_cut_blocked` (ADR-0018 §6): son, como mucho, unos 35 reintentos por hueco, más uno por cada arranque. El informe final del log terminado sigue registrando lo que quedó abierto.
- **Un arranque** no sabe si el reintento de la hora pasada ya salió, así que puede enviar uno de más. Es una petición más, y su resultado sigue las reglas de §4.
- **Un reintento que falla por otro motivo**, como `history_boundary_mismatch`, no se persiste (§4), así que la agenda sigue hasta el corte. Se acepta: cuesta lo que la agenda (§8).

### 3. Qué pide

- **El mismo rango.** `from_event_time_utc` y `to_event_time_utc` son los de la evidencia de la incidencia de apertura, para que un `complete` tenga la misma `condition_key` y la resuelva.
- **Los mismos extremos.** Un `complete` exige los dos extremos con la cotización que se recibió (ADR-0015 §4). Como la continuidad pendiente ya no existe, sus cotizaciones salen de los frames que cita la incidencia en `related_refs`, leídos del log: van ordenados, así que el anterior y el posterior al hueco se distinguen por su hora. Si la incidencia no cita los dos, el hueco no se reintenta: ningún resultado podría ser `complete`. Si en el instante de un extremo llegaron ticks con otra cotización (`source_time_conflict`), el reintento puede no dar `complete`, y entonces queda como hoy (§4). Precisión del PR 2 de §9: para leerlos, la captura busca en el índice de PostgreSQL el segmento de cada frame y lee solo ese. Si alguno ya no está en el log, no es el tick del extremo o su segmento no pasa sus comprobaciones al leerlo, ese reintento no sale: queda la alerta `history_retry_boundary_unavailable`, y la agenda sigue con la hora siguiente. La captura no se detiene por eso, como no se detiene por los segmentos anteriores al punto de control, que ya no lee (ADR-0017 §4, «Integridad de los objetos»).
- **La misma petición.** `ticks_history`, con las mismas páginas, el mismo tope de 50 y la misma comprobación de cada respuesta como respuesta pedida. Cada respuesta se persiste raw antes de interpretarse.

### 4. Qué cambia en el log y en las reglas

Nada en los contratos ni en las reglas:

- **Solo un `complete`.** Un reintento solo persiste su `HistoryRecoveryResult` si es `complete`, con el esquema de hoy, y resuelve la condición con `history_recovered`, como ya hace `applyHistoryRecovery`. Si da `partial` o `unavailable`, no persiste ningún resultado, como un intento que no es el último (ADR-0015 §4): las respuestas de Deriv quedan en el raw, las de error con su incidencia `source_error_response`, y la sesión deja una alerta saneada en stderr. Precisión del PR 2 de §9: la alerta es `history_retry_unresolved`, con el símbolo, el motivo y el estado del último intento.
- **Por qué.** El pliegue del estado vivo solo admite un `partial` o un `unavailable` que cubre exactamente una continuidad pendiente de la misma conexión ([ADR-0017](0017-punto-de-control-de-la-derivacion-en-vivo.md) §3, «Dominio de la equivalencia»), y la de un hueco reintentado ya no existe: con uno de esos resultados, el log dejaría de derivarse (`log_not_derivable`). Además, en un dataset posterior, que empieza desde el estado vacío, volvería a abrir la condición. Un `complete` cabe en las dos derivaciones: resuelve la condición abierta y, sin ella, no hace nada.
- **La salud y las estrategias.** Al resolverse, la salud vuelve a lo que digan las demás condiciones. La vista de cada instante ve la resolución en el instante del resultado, y una estrategia detenida por datos degradados vuelve sola (`F2-STOP-001`). Las decisiones anteriores no cambian (plan de Fase 2, §4, punto 2).
- **Los ticks que llegan tarde** se quedan en el raw. Las reglas 3.0.0 solo convierten en `MarketTick` los de un `complete` que resuelve una continuidad pendiente (ADR-0020 §3), y el `unavailable` ya la borró. Así, un dataset con los dos resultados dice que el hueco se resolvió, guarda la incidencia del primer intento y no tiene los ticks del hueco. Es lo que ADR-0020 §3 evitaba para una recuperación inmediata. Aquí se acepta, porque esos ticks llegan después de las decisiones que podían usarlos y añadirlos pide una versión mayor de las reglas, del normalizador y de la vista («Alternativas descartadas»).

### 5. El conector

`connector_version` sigue en `deriv-options-ws-1.1.0`. ADR-0012 §1 pide otra versión al cambiar las peticiones, los límites o el transporte. Aquí no cambia ninguno: la petición, sus páginas, sus tres intentos y su tiempo máximo son los de ADR-0015 §4, y solo cambia cuándo se envía, como ya pasa con la espera entre reconexiones. Una versión nueva pediría además un perfil nuevo, y el log activo dejaría de derivarse con `connector_version_mismatch` (`apps/market-data-worker/src/deriv/log-check.ts`).

### 6. El corte y los datasets

No cambian. Una `event_gap_unresolved` abierta sigue sin bloquear el corte (ADR-0018 §6) ni el final limpio de un dataset (ADR-0020 §7): un reintento puede llegar horas después, y ni el corte ni la publicación lo esperan. Si el `complete` cae en un dataset posterior, allí no resuelve nada, porque ese dataset empieza desde el estado vacío (ADR-0020 §7), y el dataset del hueco sigue diciendo en `dataset_log_ranges` que lo dejó abierto. Lo que resuelve es la condición del log, la que ven la salud y la vista.

El `recovered_event_count` del `complete` de un reintento, caiga en el dataset del hueco o en uno posterior, cuenta para el techo de 16 000 elementos (ADR-0020 §7; `elementsOf` en `apps/market-data-worker/src/datasets/plan.ts`) aunque sus ticks no entren. Con un hueco de horas, el dataset termina antes, y con uno de más de unas 8 horas y media de R_100, la publicación del log se detiene con `publication_segment_too_large`, como con una recuperación inmediata de ese tamaño. Se acepta, porque un hueco de tantas horas es raro y esa alerta, que el runbook trata como urgente, lo hace visible. (Precisión del PR del arreglo urgente de la publicación detenida.) Desde ese PR, un `complete` así ya no detiene la publicación cuando su segmento empieza un dataset: el plan cuenta de ese segmento lo que deriva, y los ticks del hueco, que no entran, no cuentan ([ADR-0020](0020-datasets-vivos.md) §7, «Un segmento que pasa el techo»). Solo la detiene un segmento que, derivado, también pasa el techo.

### 7. El hueco del 2026-11-30

No se rellena:

- **Con el reintento, no.** Sus logs terminaron el 2026-12-07 hacia las 00:00 UTC, y nadie vuelve a escribir en un log terminado (ADR-0018 §6).
- **La historia descargada no lo cubre.** Llega hasta el primer tick en vivo de cada símbolo, el 2026-11-01 en R_100 y el 2026-11-25 en el oro, para no solaparse con la captura ([ADR-0021](0021-mercados-reales-y-fuentes-de-investigacion.md) §4).
- **Bajarlo aparte**, sin tocar el raw, se podría: Deriv guarda los ticks de los últimos 365 días (ADR-0021 §9, punto 6), y un lote de historia de esos 10 minutos sería un dataset propio. No se hace. En la historia, ADR-0021 §4 deja un tramo sin ticks como incidencia, sin rellenarlo nunca, y la dirección técnica aplica aquí lo mismo. Además, la vista y la búsqueda leen cada log por separado y no lo usarían sin más cambios, y son unos 10 minutos de cada símbolo.

### 8. Seguridad y costo

- **Seguridad.** El reintento usa la conexión pública de Deriv, sin autenticación, como hoy (ADR-0012). No hay credenciales, permisos ni datos nuevos.
- **Deriv.** Un hueco de 10 minutos cabe en una página por intento: como mucho 3 peticiones por reintento.
- **R2.** Cada evento durable es una escritura de clase A y dos lecturas de clase B que lo verifican ([ADR-0016](0016-alojamiento-del-sistema-de-datos.md), «Consecuencias»). En el peor caso, unos 35 reintentos de 3 intentos de 50 páginas: unas 5250 respuestas por hueco y log, más 150 por cada arranque; con uno de 10 minutos, unas 105, más 3 por arranque. La captura gasta unos 3,5 millones de clase A al mes, y R2 cobra 3 por encima del millón gratuito (evidencia de F2.5b, «El costo»): faltan unos 500 000 para el siguiente. Las de clase B son el doble, más unas pocas por reintento para leer los dos frames de los extremos, y ya se pagan por millones (evidencia de F2.5b, «El costo»).
- **El plan de Fase 2 (§11)** no cambia. El PR de código cuenta las operaciones de un reintento en local y las pone en su descripción.

### 9. Secuencia de entrega

1. Esta ADR, con la decisión del propietario en las decisiones vigentes y en `PROJECT_STATUS.md`.
2. El código en `apps/market-data-worker`: la agenda de §2 sobre el estado vivo, los extremos de §3 y el runbook de ingesta. Sus pruebas salen de esta ADR: la agenda con un reloj inyectado, el arranque a mitad de agenda, los motivos que no se reintentan, el `complete` que resuelve la condición, en la derivación completa, en el pliegue y en la vista, el `partial` y el `unavailable` que no se persisten, el reintento que no sale sin conexión suscrita, con otra recuperación del símbolo en curso, también otro reintento, ni con una continuidad pendiente del símbolo, y el corte que termina la agenda.

La segunda parte de «Huecos de la captura» va después, con su propia ADR.

## Consecuencias

- Un hueco con historia que Deriv no entregó por un fallo pasajero deja de parar las estrategias hasta el corte. Si Deriv no responde en todo el log, todo queda como hoy.
- Un reintento que falla no deja resultado en el log (§4). Lo que se sabe de él son las respuestas de Deriv en el raw y la alerta de stderr.
- Un dataset puede decir que un hueco se resolvió sin tener sus ticks (§4). Están en el raw y su `HistoryRecoveryResult` los cuenta.

## Alternativas descartadas

- **Que los ticks que llegan tarde entren en los datasets.** Pide reglas 5.0.0, otro perfil de publicación, otra versión de la vista y sus vectores en TypeScript y en Python, varios PR antes del arreglo. Esos ticks llegan después de las decisiones que podían usarlos.
- **Reintentar cada minuto.** Durante un fallo largo pide a Deriv unas 10 000 historias por semana, y deja en R2 unas 30 000 respuestas o más, frente a unas 105 con la agenda de §2 y un hueco de 10 minutos. La agenda prueba pronto y después espacia.
- **Persistir también los reintentos que fallan.** Pide cambiar el pliegue y las reglas, con otra versión, para que admitan un `partial` o un `unavailable` sin continuidad pendiente con los mismos IDs en las dos derivaciones (ADR-0017 §4), y no añade nada que las respuestas en el raw no digan.
- **Reintentar también en el log siguiente.** Ese log no tiene la condición, así que un `complete` allí no resolvería nada.

## Condiciones de revisión

- Si un reintento no resuelve en la práctica huecos de fallos pasajeros, se revisa la agenda con lo medido.
- Si los ticks que llegan tarde se necesitan en un dataset, se revisa §4 con otra versión de las reglas.
- Si un `complete` tardío detiene una publicación por el techo (§6), se revisa cómo lo cuenta el plan de los datasets. (Precisión del PR del arreglo urgente de la publicación detenida: revisado en §6, desde la historia de la captura del 2026-12-28.)
- Si el propietario quiere rellenar el hueco del 2026-11-30, se revisa §7 antes del 2026-11-30 de 2027, mientras Deriv guarde esos ticks.

## Referencias verificadas

- Las horas, los errores y las incidencias del 2026-11-30: leídos por el agente el 2026-12-11 en `buoh_datasets.dataset_quality_incidents` y en los frames del log 6 de R_100 y del log 2 del oro, con su acceso de solo lectura.
- El código citado, en `main` el 2026-12-11, después del PR #234.
