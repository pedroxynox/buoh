# ADR-0031: Historia de las paradas previstas de la captura

- **Estado:** Aceptada
- **Fecha:** 2026-12-17
- **Ámbito:** Fase 2: la captura en vivo de `ingest` (`F2-DEPLOY-001`) y las estrategias que se detienen por datos degradados (`F2-STOP-001`). Es la tercera parte de «Huecos de la captura» y la decisión de «Huecos de las paradas previstas» ([decisiones vigentes](../../gobierno/decisiones-vigentes.md)), después de [ADR-0029](0029-reintento-de-los-huecos-de-la-captura.md) y [ADR-0030](0030-captura-durante-un-fallo-de-r2.md). No crea directorios ni dependencias.
- **Decisores:** Propietario de buoh (arreglar ya los huecos de las paradas previstas, antes de las demás tareas, decidido el 2026-12-17), a propuesta de la dirección técnica (lo demás).
- **Sustituye:** en los logs con el perfil de §3, la regla de [ADR-0018](0018-sistema-de-datos-en-produccion.md) §5 («Historia») y de [ADR-0020](0020-datasets-vivos.md) §4 («Paradas programadas») por la que una parada programada no recupera su historia.
- **Precisa:** la fila «Despliegue o reinicio programado» de [ADR-0015](0015-reconexion-recuperacion-y-salud-f1-5.md) §10, que la dejaba para el plan de alojamiento, y su fila de «Alternativas descartadas»; ADR-0018 §6 («Cortar»), con el corte sin cerrar la conexión (§5); lo que dicen de un cierre pedido [ADR-0022](0022-modelo-de-estrategia.md) §7 y [ADR-0024](0024-semantica-del-backtest.md) §2 y §5 (§7), y el perfil equivalente de ADR-0024 §4 (§6); el gráfico de [ADR-0019](0019-api-cuentas-y-auditoria.md) §8 (§7); y `ConnectionClosed` de los [contratos de dominio](../contratos-de-dominio.md), con un cierre sin símbolos afectados en el corte (§5); y, con el PR 2b1, los `req_id` de [ADR-0012](0012-catalogo-y-adaptador-publico-de-deriv.md) §5, que no vuelven a 1 en la conexión que sigue el socket del corte.

## Resumen para el propietario

- **Qué decide.** Cuando la captura se para a propósito (un despliegue, un reinicio del VPS o una parada a mano), al volver a arrancar pide a Deriv los ticks de esos segundos, como ya hace después de una caída. En el corte semanal del log no hace falta pedir nada: la captura cambia de log sin cerrar la conexión con Deriv, así que no se pierde ningún tick, salvo en unos pocos casos raros o en un fallo durante el cambio (§5; §10, precisión del PR 2b1).
- **Para qué.** Son los únicos huecos que quedaban sin arreglo: unos segundos en cada despliegue y en cada corte, y minutos si se reinicia el VPS. Con esto, los datos de la investigación y del bot llegan completos.
- **Qué cambia en los datos.** Hace falta otra versión de las reglas de los datos (la 5.0.0) y otro perfil de cada mercado. Entra sola en el corte semanal, entre una y dos semanas después del PR que la activa; los logs anteriores no cambian. Las estrategias aceptan los dos perfiles, así que nada se detiene por el cambio.
- **Lo que no arregla.** Una parada de más de unas 27 horas en R_100, o de unas 14 en el oro, no cabe en lo que la captura pide a Deriv y queda como un hueco sin resolver, como tras una caída igual de larga. Una de más de unas 8 horas y media de R_100, o de unas 4 del oro, trae más ticks de los que caben en un dataset y detiene la publicación de ese log con una alerta urgente, también como tras una caída. En el corte semanal, la investigación sigue tratando el paso de un log al siguiente como hoy, aunque ya no falte ningún tick.
- **Costo.** Ninguno que se note: una petición a Deriv por parada y mercado, y unas 150 escrituras de R2 al mes.
- **Riesgo.** No hay llaves, permisos ni datos nuevos, y no cambia nada de dinero real. Los PR de código despliegan la captura: fusionarlos antes del 2026-12-21 arriesga los 7 días buenos que pide el día 8 de la mudanza.
- **Qué apruebas al fusionarla.** Todo lo de arriba y el orden de sus PR (§10).

## Contexto

En una parada prevista, la captura recibe `SIGTERM`: pide `forget_all`, cierra la conexión con `requested` y suelta el bloqueo (ADR-0015 §3). Las reglas en vivo, las 3.0.0 desde los datasets vivos, solo dejan la continuidad pendiente tras un cierre no pedido ([contratos de dominio](../contratos-de-dominio.md), reglas 1.0.0, «Continuidad»; `applyConnectionClosed` en `packages/domain/src/derivation-rules.ts`). Tras un cierre pedido, la captura no tiene nada que pedir, y los ticks de esos segundos faltan para siempre. ADR-0015 lo dejó para el plan de alojamiento, ADR-0018 §5 lo mantuvo y ADR-0020 §4 lo revisó con lo medido: en 11 días, 14 paradas y 23 ticks. Para recuperarlos hacía falta otra versión de las reglas y del pliegue, y se dejó así.

Lo medido desde entonces:

- **Despliegues.** El 2026-11-12 en Render, el último frame de Deriv a las 23:43:22.964 y el primero del proceso nuevo a las 23:43:30.351 UTC, unos 7 s ([evidencia de F2.4](../../operacion/evidencia-datos-f2-4.md)). En el VPS, el actualizador despliega igual, con dos instancias que se turnan el bloqueo ([ADR-0028](0028-produccion-en-un-vps-de-ovhcloud.md) §4, «Despliegue de `ingest` sin corte»).
- **La mudanza.** El traspaso del 2026-12-14 dejó el único hueco de esos minutos, de las 00:18:36 a las 00:18:52 en R_100 y de las 00:18:37 a las 00:18:51 en el oro ([evidencia de la mudanza](../../operacion/evidencia-de-la-mudanza.md)).
- **El corte semanal.** El del log 2 al 3, el 2026-11-09: el último evento del log 2 a las 00:00:01.786 y la conexión del log 3 a las 00:00:05.594 ([evidencia de producción de F2.2](../../operacion/evidencia-produccion-f2-2.md)). El corte para la sesión como una parada y abre otra conexión en el log siguiente (ADR-0018 §6, «Cortar»).
- **Un reinicio del VPS o una parada a mano** también terminan con `SIGTERM`, y su hueco dura lo que tarde la captura en volver.

Una caída, en cambio, deja un cierre no pedido (`close_not_recorded`, ADR-0015 §3), y la captura pide la historia del hueco al volver (ADR-0015 §4) y la reintenta si Deriv no la da (ADR-0029). Sus ticks entran en los datasets (ADR-0020 §3).

## Decisión

### 1. Qué paradas

Las que cierran la conexión con `requested` mientras está suscrita a su símbolo: un despliegue, un reinicio del VPS, una parada a mano y el corte semanal de hoy. Los cierres pedidos sin suscripción, como el del mercado cerrado o el de un catálogo que no se pudo guardar antes de suscribirse, no tienen símbolos afectados (`affected_symbols` vacío, `connection.ts`) ni nada que perder, y no cambian.

### 2. Las reglas 5.0.0

Las reglas 3.0.0 con una diferencia: un `ConnectionClosed` `requested` deja pendiente la continuidad de cada uno de sus `affected_symbols`, desde su high-watermark, como uno no pedido. No crea la incidencia `connection_lost` ni abre su condición: una parada prevista no es una pérdida de la conexión. La salud sí cambia (§7).

- **Lo demás, igual.** La continuidad pendiente se decide con las reglas de siempre: un primer tick posterior cuya separación no supera `maximum_event_gap_ms` la demuestra sin historia (precisión del PR 2a: es la regla de siempre, `applyTickContinuity`); si no, la decide un `HistoryRecoveryResult` del rango exacto. Un `complete` convierte en `MarketTick` los ticks de su historia (ADR-0020 §3), y un `partial` o un `unavailable` deja `event_gap_unresolved`, que reintenta la agenda de ADR-0029.
- **Versiones.** `quality_rule_version` `5.0.0`, el número siguiente de la serie después de las reglas de los lotes 4.1.0 ([contratos de dominio](../contratos-de-dominio.md), «Versionado y compatibilidad»), con normalizador 5.0.0, porque de los mismos eventos salen otros `MarketTick`, y el esquema de incidencias 2.0.0, porque no hay incidencias nuevas. Es mayor porque cambia el resultado de una entrada que 3.0.0 ya define. Con las demás entradas dan lo mismo que 3.0.0.
- **El pliegue y la vista.** El pliegue del estado vivo (ADR-0017 §3) y la vista de cada instante (ADR-0024 §2) aplican la misma regla con el perfil de cada log, como hoy. Para un log de reglas 3.0.0 dan exactamente lo mismo que hoy, así que la vista no cambia de versión: es una entrada nueva, como la que justificó no versionar en ADR-0015 §2.
- **Compatibilidad.** El replay conserva el lector y la recomputación de 1.0.0, 2.0.0 y 3.0.0. El perfil de medición sigue con las reglas 2.0.0.

### 3. Los perfiles y cuándo entran

- **Un perfil nuevo por mercado.** `deriv_options-publication-v2-<símbolo>`, para R_100 y el oro: el perfil v1 de cada uno, con sus mismos umbrales (ADR-0020 §1 y ADR-0021), y `quality_rule_version` `5.0.0`. Los v1 no cambian.
- **Cuándo.** Cada log se deriva entero con un solo perfil (ADR-0020 §4). `buoh-operaciones` da el v2 a cada log que prepara desde el PR que lo activa (§10), así que entra en el corte semanal que empieza el primero de esos logs, entre una y dos semanas después del despliegue. No hay que parar la captura ni reconstruir puntos de control. Los logs anteriores, y sus datasets, se quedan con el v1.

### 4. La captura al volver a arrancar

No cambia lo que pide ni cómo. Al arrancar, la sesión deriva el estado del log (ADR-0015 §5, desde su punto de control) y, en un log con el perfil v2, ve la continuidad pendiente que dejó el cierre pedido. Pide su historia por la conexión nueva, 2000 ms después del primer tick posterior al cierre, con las páginas, los tres intentos y las comprobaciones de ADR-0015 §4, y si queda sin resolver, la reintenta con la agenda de ADR-0029. Es lo que ya hace tras una caída. Vale igual si arranca la otra instancia de un despliegue, el mismo proceso tras un reinicio o el que arranca el propietario a mano.

`connector_version` sigue en `deriv-options-ws-1.1.0`: las peticiones, sus páginas, sus límites y su transporte son los de hoy (ADR-0012 §1; ADR-0029 §5).

### 5. El corte semanal, sin cerrar la conexión

Recuperar en el log *n*+1 los segundos del corte pediría pasarle el high-watermark del log *n*, y nada del estado de un log pasa a otro (ADR-0017 §7). En su lugar, el corte deja de cerrar la conexión con Deriv:

- **En el log *n*.** El corte cierra su conexión con `requested`, sin `forget_all` y con `affected_symbols` vacío: la suscripción sigue, en el log siguiente, así que ningún símbolo pierde datos. Con un cierre así, las reglas 5.0.0 no dejan nada pendiente, y el log *n* termina limpio, como hoy.
- **En el log *n*+1.** La misma conexión con Deriv sigue como una conexión nueva del log, con su `ConnectionOpened` (`supersedes_connection_id: null`, ADR-0018 §6), su catálogo, pedido por esa misma conexión, y su esquema de fuente guardado. Cada frame que llega después del cierre en el log *n* se escribe en el log *n*+1, en orden, después de su apertura: ninguno se pierde ni se escribe en los dos.
- **Cuándo no.** El corte sin cerrar la conexión es solo el del log limpio (ADR-0018 §6) sin una petición de historia en curso. Un corte con un reintento de ADR-0029 en curso, que no bloquea el corte (ADR-0029 §6), y el corte forzado de las 24 horas, también con la recuperación de un hueco en curso, cierran la conexión como hoy, con `forget_all` y su símbolo afectado: así ninguna página de la historia llega a un log que no la pidió, y el corte no espera a nada. Los segundos de ese corte quedan entre los dos logs (§8): en un log v2, ese cierre deja la continuidad pendiente en el log *n*, sin resultado posible, en su último dataset y en su informe final. Los dos son raros: solo hay reintentos tras un hueco sin resolver, y salen a los 5, 15, 60 y 180 minutos y después cada 6 horas (ADR-0029 §2), y el corte forzado solo llega si el log no está limpio en 24 horas o si el log siguiente no está preparado en ese tiempo (ADR-0018 §6).
- **Las respuestas en vuelo.** Cualquier otra respuesta que llega después del cierre en el log *n*, como un `pong`, es un frame más del log *n*+1. Los `req_id` siguen creciendo en la misma conexión de Deriv, así que en el log *n*+1 no empiezan en 1: las reglas solo piden que crezcan dentro de cada conexión del log (ADR-0020 §3), y los contratos de dominio, que hoy dicen que vuelven a empezar en cada conexión, se precisan con el PR 2b.
- **Si falla el catálogo** del log *n*+1, la conexión se cierra como hoy, pero ya con su símbolo afectado. Si ya llegó un tick al log *n*+1 y el log es v2, las reglas 5.0.0 dejan la continuidad pendiente desde él, y la recupera la conexión siguiente. Si no llegó ninguno, el log no tiene high-watermark, no queda nada pendiente, y el hueco queda entre los dos logs, como en un fallo del cambio (§8).
- **La vista** sigue tratando el paso de un log al siguiente como hoy (ADR-0024 §2 y §4): el primer tick del log *n*+1 lleva `after_unrecorded`, aunque no falte ningún tick. Unir los dos logs sin ese intervalo pediría que la vista lea el final del log anterior, otra versión de la vista; queda en «Condiciones de revisión».
- **Lo que no cambia.** El momento limpio, las 24 horas, `log_cut_blocked` y el bloqueo, que el proceso conserva entre las dos sesiones (ADR-0018 §6). Una conexión ya cerrada a la hora del corte se abre como hoy.
- **Si algo falla en el cambio.** Si la conexión se pierde o el proceso cae mientras cambia de log, la pérdida queda como hoy: un cierre no pedido en el log que tenía la conexión, con su historia, o, entre los dos logs, un hueco que no se recupera (§8).
- **El contrato.** `ConnectionClosed` admite ya `affected_symbols` vacío; los contratos de dominio suman el caso del corte al de la conexión sin suscripción. Una conexión del log sigue siendo una apertura y su cierre; que dos conexiones de dos logs usen el mismo socket no lo ve ningún lector.

### 6. Las estrategias aceptan los dos perfiles

Una estrategia declara el perfil de publicación de su secuencia en vivo, y solo acepta ese o uno equivalente (ADR-0022 §7; ADR-0024 §4). Para que una búsqueda o un backtest sobre logs v1 y v2 no se rechacen, el v1 y el v2 de un mismo símbolo son equivalentes entre sí: tienen la misma fuente, el mismo esquema y los mismos umbrales, y solo difieren en que el v2 recupera las paradas previstas. La equivalencia de la historia descargada (ADR-0024 §4) sigue igual. Cada decisión sigue guardando el perfil con el que se tomó. La comprueban, con el mismo criterio, `apps/backtest` y el motor (`research/python`, donde hoy se compara el perfil de la serie con el de cada mercado), y llega al motor antes que el primer dataset v2 (§10). El motor `shadow` de [ADR-0026](0026-motor-de-senales-shadow.md), desde F2.9, la aplica igual.

### 7. La salud y las estrategias durante una parada

- **La salud.** Desde el cierre pedido hasta el resultado de la historia, la continuidad pendiente la deja en `recovering` (contratos de dominio, reglas 1.0.0, «Salud derivada»), en lugar de `paused` hasta la conexión siguiente y `healthy` enseguida. En la vista de cada instante, que no tiene salud mínima, es `recovering` todo ese tiempo; en `data:health`, sin escritor vivo, la regla 4 de ADR-0015 §8 le suma su mínimo `paused`, y con el latido del proceso nuevo, `recovering`. Una estrategia se detiene igual por datos degradados y vuelve sola con `healthy` (ADR-0022 §7; `F2-STOP-001`).
- **Una posición abierta** espera al resultado y aplica primero los ticks de la historia, como tras un cierre no pedido, en lugar de seguir con los que llegan (ADR-0022 §7, «Mientras está detenida»). La vista retiene los ticks del flujo hasta ese resultado, como tras una caída (ADR-0024 §2 y §5). Solo si el hueco no se recupera queda el intervalo sin datos, con la marca y el resultado estimado de ADR-0024 §5.
- **Un dataset** no termina entre el cierre pedido y su resultado, porque no sería un final limpio (ADR-0020 §7), salvo que llegue a su techo o que el log termine antes del resultado: la historia de la parada entra casi siempre en el mismo dataset que su cierre. El último dataset de un log terminado se publica sin esperar y deja lo abierto en `dataset_log_ranges` (ADR-0020 §7).
- **El gráfico** de la API sigue sin dibujar los ticks recuperados (ADR-0020 §4), pero hoy solo admite una parada sin historia: `capture_stopped` va siempre con `not_requested`, y una parada cubierta por una historia saldría como `connection_lost` (`chartGapSchema` en `packages/contracts/src/api.ts`; `assembleChartWindow` en `chart-window.ts`). Desde el PR 2b, en los logs v2, `capture_stopped` lleva lo que dijo su historia (`pending`, `recovered`, `partial` o `unavailable`), como `connection_lost`, y `not_requested` queda para las paradas de los logs v1. La web la muestra como «Captura parada», con el resultado de su historia. El PR 2b cambia ese contrato, la vista de Mercados y, con él, ADR-0019 §8 y el [concepto de interfaz](../../diseno/concepto-de-interfaz.md).

### 8. Lo que no se recupera

- **Una parada muy larga.** Las 50 páginas de 1000 ticks de ADR-0015 §4 cubren unas 27 horas de R_100, con un tick cada 2 s, y unas 14 del oro, con uno por segundo. Una parada más larga da `partial` con `history_page_limit`, que ADR-0029 §1 no reintenta, como una caída igual de larga.
- **Una parada que pasa del techo de un dataset.** El techo de 16 000 elementos cuenta los ticks que trae la historia (ADR-0020 §7). Con una parada de más de unas 8 horas y media de R_100, o de unas 4 del oro, con un tick por segundo, la publicación de ese log se detiene con `publication_segment_too_large`, que el runbook trata como urgente, como con la historia de una caída igual de larga (ADR-0029 §6).
- **El paso de un log al siguiente en la vista** (§5).
- **Una parada que pasa del corte.** Si la captura vuelve más de 24 horas después de la hora de corte de su log, salta al log siguiente (ADR-0018 §6, «Al arrancar»), y la continuidad pendiente queda en el log que deja, en su informe final.
- **Un corte que cierra la conexión**, por una petición de historia en curso o a las 24 horas, y un fallo en el cambio de log (§5).
- **Los logs v1,** que ya están escritos, ni ningún hueco anterior al v2.

### 9. Seguridad y costo

- **Seguridad.** La historia se pide por la conexión pública de Deriv, sin autenticación, como hoy (ADR-0012). No hay credenciales, permisos ni datos nuevos.
- **Deriv.** Una parada de segundos o de minutos cabe en una página: una petición por parada, tres si falla.
- **R2.** Cada página y cada `HistoryRecoveryResult` son un evento durable: una escritura de clase A y dos lecturas de clase B ([ADR-0016](0016-alojamiento-del-sistema-de-datos.md), «Consecuencias»). Una parada de segundos deja dos eventos en cada una de las dos capturas, R_100 y el oro. Con el ritmo de ADR-0020 §4, 14 paradas en 11 días, son unas 150 operaciones de clase A y 300 de clase B al mes, frente a los unos 500 000 que faltaban el 2026-12-11 para el siguiente millón de clase A (ADR-0029 §8). El corte sin cerrar la conexión no añade ninguna.
- **El plan de Fase 2 (§11)** no cambia.

### 10. Secuencia de entrega

1. Esta ADR, con la decisión del propietario en las decisiones vigentes y en `PROJECT_STATUS.md`.
2. **PR 2a, las reglas.** En `packages/domain`, las reglas 5.0.0 en la derivación, el pliegue y la vista, con un vector sintético nuevo; la equivalencia de §6 en `apps/backtest` y en `research/python`; y los contratos de dominio. Ningún log usa todavía las reglas 5.0.0. Sus pruebas salen de esta ADR: el cierre pedido con y sin símbolos afectados, la reconexión que demuestra la continuidad sin historia, el `complete` con sus ticks, el `unavailable` y el reintento de ADR-0029, el pliegue frente a la derivación completa en cada límite de segmento, la vista que retiene los ticks hasta el resultado, los logs de reglas 3.0.0 con el mismo resultado de hoy y los perfiles v1 y v2 equivalentes.

   (Precisión del PR 2a.) La v2 del perfil de cada símbolo ya la arma `derivPublicationQualityProfile` en `apps/market-data-worker`, para fijar el SHA-256 de su JCS en la tabla de perfiles equivalentes (§6), pero ningún log la recibe hasta el PR 2b. La tabla está en `packages/strategy-sdk` (`EQUIVALENT_PUBLICATION_PROFILES`) y en `research/python/buoh_research/host.py`, y la fija [`test-vectors/strategy-host/v1/profiles.json`](../../../test-vectors/strategy-host/v1/profiles.json). Ni la vista de cada instante ni el anfitrión cambian de versión, porque para lo que ya existe dan lo mismo que antes. Su vector es `packages/domain/test/rules-5-0-0.test.ts` ([contratos de dominio](../contratos-de-dominio.md), «Semántica ejecutable de reglas 5.0.0»).

3. **PR 2b, la captura.** En `apps/market-data-worker`, los perfiles v2, que `buoh-operaciones` da a los logs nuevos, y el corte sin cerrar la conexión (§5), con el runbook de ingesta; y el gráfico de §7, en su contrato, en la API y en la web. Va después de que el motor tenga el 2a. Sus pruebas: el log nuevo con el v2, el arranque tras una parada que pide la historia, el corte que no pierde ni duplica frames, también con frames en la cola, la conexión que se pierde durante el cambio, el corte con un reintento de ADR-0029 en curso y el forzado, también con una recuperación en curso, que cierran la conexión como hoy, el catálogo que falla en el log nuevo antes y después de su primer tick y la parada del gráfico con cada resultado de su historia.

   (Precisión del PR 2b1.) El propietario partió el 2b en dos el 2026-12-18, cada uno en su propia sesión ([decisiones vigentes](../../gobierno/decisiones-vigentes.md), «El PR 2b de ADR-0031 en dos»). El **2b1** es el corte sin cerrar la conexión (§5), con el runbook de ingesta y los contratos de dominio, y sus pruebas: el corte que no pierde ni duplica frames, también con frames en la cola, la conexión que se pierde durante el cambio, el corte con un reintento de ADR-0029 en curso y el forzado, también con una recuperación en curso, que cierran la conexión como hoy, y el catálogo que falla en el log nuevo antes y después de su primer tick. El **2b2** es lo demás: los perfiles v2 que `buoh-operaciones` da a los logs nuevos, la publicación con el v2, el gráfico de §7 en su contrato, la API y la web, el runbook, la línea de «Replay» con `data:replay` de las reglas 5.0.0, ADR-0019 §8 y el concepto de interfaz, con el log nuevo con el v2, el arranque tras una parada que pide la historia y la parada del gráfico con cada resultado de su historia. El 2b2 va con el 2b1 fusionado: sin él, cada corte semanal de un log v2 dejaría la continuidad pendiente. En el 2b1, el socket del corte espera a la conexión del log siguiente como mucho 15 s: con el último `ping` hasta 45 s antes, el cliente no pasa de 60 s sin enviar nada, el máximo de los 30 a 60 s en que Deriv recomienda un `ping` (ADR-0004 §2). Lo que guarda mientras espera cuenta, junto con lo que todavía retiene la cola del log *n*, para los límites de la cola de ingesta (ADR-0004 §7; ADR-0012 §4). Si no llega a tiempo o pasa de esos límites, el socket se cierra, con la alerta `log_cut_handover_lost`, y el hueco queda entre los dos logs, como en un fallo durante el cambio (§8). Tampoco se deja el socket sin la respuesta a la suscripción, que solo puede faltar en los primeros segundos de una conexión: ese corte, un tercer caso raro además de los dos de §5, también cierra la conexión como hoy. Una señal que el socket guarda mientras espera conserva su hora: un cierre del socket en esos segundos queda en el log *n*+1 con la hora en que se perdió la conexión. Lo que esta ADR deja al PR 2b queda así: los `req_id` de los contratos de dominio (§5) y el corte que ya no pierde ticks («Consecuencias»), en el 2b1; el gráfico de §7, en el 2b2.

   (Precisión del PR 2b2.) `buoh-operaciones` da la v2 a cada log nuevo de R_100 y del oro (`sequenceProfileRow`); los ya preparados se quedan con la v1. Cada lector arma el perfil v1 o v2 de la fila del log (`createDerivLogProfile`, con `derivLogProfileVersion`), y cualquier otra fila sigue fallando cerrado. La publicación en vivo toma la versión de la fila: con la v2, la v2; con la v1 o sin fila, como los logs de antes del PR 5 de ADR-0020, la v1, como hasta ahora; con otra, `profile_mismatch`. En el gráfico, con las reglas 5.0.0, el hueco de una parada es el de su continuidad pendiente, el del resultado de su historia o el pendiente del estado vivo, y cada hueco lleva la causa del primer cierre cuyo high-watermark + 1 ms es su inicio: una parada tras una conexión perdida sin ningún tick nuevo sigue siendo una conexión perdida, como en las reglas 3.0.0. Para saberlo, el gráfico cuenta también los cierres no pedidos, y el principio de la ventana es una conexión perdida si la captura está sin conexión con `connection_lost` abierta. Una parada cuya continuidad demuestra un tick posterior no deja hueco, porque no falta ningún tick. El contrato del gráfico solo cambia una regla entre campos: `not_requested` sigue siendo solo de `capture_stopped`, pero `capture_stopped` ya puede llevar los demás resultados, también sin fin con `pending`; el JSON Schema del OpenAPI no cambia.

Los dos PR de código despliegan la captura en el VPS de producción. Fusionarlos antes del 2026-12-21 arriesga los 7 días buenos que pide el día 8 de la mudanza (ADR-0028 §13; runbook de producción en el VPS, «El día 8»).

## Consecuencias

- Una parada prevista deja de perder ticks, en los logs v2, y sus ticks entran en los datasets.
- Desde cada parada hasta su historia, la salud es `recovering`, como tras una caída, salvo en `data:health` mientras no hay escritor vivo, que le suma su mínimo `paused` (§7).
- El corte semanal no pierde ticks desde el PR 2b, salvo en los cortes que cierran la conexión o en un fallo durante el cambio (§5), pero la vista sigue tratando el paso de un log al siguiente como hoy (§5).
- Conviven dos perfiles por mercado, equivalentes para las estrategias.

## Alternativas descartadas

- **Que la parada no escriba su cierre**, para que el arranque siguiente lo repare como una caída. No cambia las reglas, pero cada despliegue dejaría una `connection_lost` falsa en los datasets y rompería el criterio 4 de la puerta de F1.5, que pide un cierre `requested` tras `SIGTERM` (ADR-0015 §12). Ese criterio pide también que no quede ningún hueco oculto, y con las reglas 5.0.0 el de la parada queda pendiente y a la vista hasta su historia.
- **Pedir en el log siguiente la historia del corte.** Pide pasar el high-watermark de un log a otro, con un campo nuevo en `ConnectionOpened` y otra regla, contra ADR-0017 §7. El corte sin cerrar la conexión no pierde nada que recuperar.
- **Solapar dos conexiones en el corte**, una por log. Dejaría los mismos ticks en los dos logs y en dos datasets seguidos.
- **Un perfil nuevo sin equivalencia.** Las estrategias declaradas con el v1 se detendrían en los logs v2, y solo volverían a mano (ADR-0022 §7).

## Condiciones de revisión

- Si un despliegue deja, en la práctica, la salud en `recovering` más de unos segundos después de que vuelve la captura, se revisa §7 con lo medido.
- Si el cambio de log sin cerrar la conexión pierde o duplica frames en producción, se revisa §5.
- Si el intervalo que la vista deja en cada corte detiene o estima demasiadas decisiones, se revisa la unión de los logs de ADR-0024 §4.
- Si las paradas largas son frecuentes, se revisa el tope de páginas de ADR-0015 §4.

## Referencias verificadas

- Las horas de las paradas: las evidencias enlazadas en «Contexto».
- El código citado, en `main` el 2026-12-17, después del PR #251: `applyConnectionClosed` en `packages/domain/src/derivation-rules.ts`, el cierre pedido en `onClosed` de `packages/domain/src/data-view.ts`, los `affected_symbols` de un cierre en `apps/market-data-worker/src/deriv/connection.ts`, `RULE_SETS` en `packages/domain/src/profile.ts`, la comparación del perfil en `research/python/buoh_research/compiled_loop.py`, `chartGapSchema` en `packages/contracts/src/api.ts` y `assembleChartWindow` en `apps/market-data-worker/src/source-log/chart-window.ts`.
