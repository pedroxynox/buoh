# ADR-0030: La captura sigue recibiendo ticks mientras falla una escritura en R2

- **Estado:** Aceptada
- **Fecha:** 2026-12-11
- **Ámbito:** Fase 2: la captura en vivo de `ingest` (`F2-DEPLOY-001`), para que un fallo pasajero del almacenamiento de objetos no corte la conexión ni detenga las estrategias por una conexión perdida (`F2-STOP-001`). Es la segunda parte de «Huecos de la captura» ([decisiones vigentes](../../gobierno/decisiones-vigentes.md)); la primera es [ADR-0029](0029-reintento-de-los-huecos-de-la-captura.md). No crea directorios ni dependencias.
- **Decisores:** Propietario de buoh (arreglar los huecos de la captura, con el panel del motor, decidido el 2026-12-08, y hacerlo ya, decidido el 2026-12-11), a propuesta de la dirección técnica (lo demás).
- **Complementa:** [ADR-0004](0004-pipeline-y-reproduccion-de-datos-fase-1.md) §3 y §12, [ADR-0005](0005-persistencia-local-y-formato-fisico-f1-3.md) §4, [ADR-0012](0012-catalogo-y-adaptador-publico-de-deriv.md) §5 y [ADR-0015](0015-reconexion-recuperacion-y-salud-f1-5.md) §3, §4, §12 y «Consecuencias», que cierran la entrada y reconectan tras cualquier fallo de persistencia, [ADR-0018](0018-sistema-de-datos-en-produccion.md) §6, cuyo momento limpio para el corte no contaba con una espera, y el «Registro operativo de persistencia y límites» de los [contratos de dominio](../contratos-de-dominio.md), con un puntero en cada uno; y la lectura de ADR-0012 §1 sobre la versión del conector (§5). No cambia ADR-0018 §10 (§1 y §6).

## Resumen para el propietario

- **Qué decide.** Cuando R2 falla al guardar un dato, la captura no cuelga la conexión con Deriv: sigue recibiendo los ticks, los guarda en la fila de espera que ya tiene y vuelve a intentar guardar ese dato: primero al segundo, después con esperas de 2, 4, 8 y 16 segundos y luego cada 30, durante 5 minutos como mucho, con un último intento a los 5 minutos.
- **Para qué.** Hoy cada fallo de R2 corta la conexión, la vuelve a abrir y pide a Deriv los ticks que faltan. Del 2026-11-09 al 2026-12-11, R2 falló 485 veces al guardar un dato del log, y 6 más al volver a abrirlo. Mientras tanto, las estrategias se detienen por la conexión perdida, y si Deriv no entrega esos ticks queda un hueco, como el del 2026-11-30. Con el cambio, un fallo de menos de 5 minutos no deja ningún hueco: los ticks se guardan tal como llegaron, solo que unos segundos más tarde.
- **Lo que no cambia.** Ningún tick se usa antes de quedar guardado. Si R2 sigue fallando a los 5 minutos, o si la fila de espera se llena, la captura hace lo de hoy.
- **Lo que se ve.** La salud dice `paused` mientras espera, y el fallo queda registrado igual que hoy. Una escritura que tarda más de 10 segundos también cuenta ahora como un fallo. Durante la espera, una estrategia en vivo se para igual por datos viejos, pero vuelve sola con los ticks nuevos, sin esperar a la historia de Deriv.
- **Costo.** Ninguno que se note: unas pocas escrituras más por fallo, y menos lecturas que hoy, porque ya no vuelve a abrir el log.
- **Riesgo.** No hay llaves, permisos ni datos nuevos, y no cambia nada de dinero real.
- **Qué apruebas al fusionarla.** Todo lo de arriba y el orden de sus dos PR (§7).

## Contexto

Lo que hace hoy `ingest` cuando no se confirma la escritura de un evento del log:

- **Escribe de uno en uno.** Cada frame que llega de Deriv recibe su hora de recepción (`received_at_utc`) al llegar y entra en la cola de la conexión, de 1000 eventos y 33 554 432 bytes ([ADR-0012](0012-catalogo-y-adaptador-publico-de-deriv.md) §4). Un solo consumidor escribe cada evento: primero su objeto en R2, verificado al releerlo (`raw_object_write`, `writeVerified`), y después su fila en el índice de PostgreSQL (`source_event_index`), en `SourceEventLog.append` (`apps/market-data-worker/src/source-log/source-event-log.ts`). Solo con las dos confirmadas el evento es durable, y solo entonces sale su tick o se interpreta su respuesta ([ADR-0005](0005-persistencia-local-y-formato-fisico-f1-3.md) §4; ADR-0012 §5, «Raw primero»).
- **Un fallo cierra todo.** El primer error invalida la instancia del log (`LogPersistenceError`), registra `persistence_unavailable`, pausa la entrada, vacía la cola y cierra el socket (ADR-0004 §12; `RawFirstIngestor` y `DerivConnection`, en `apps/market-data-worker/src/ingestion/raw-first-ingestor.ts` y `src/deriv/connection.ts`). La sesión espera, vuelve a abrir el log desde los almacenes, releyendo cada objeto del segmento abierto, escribe el cierre que falta (`close_not_recorded`), abre otro socket y pide la historia del hueco ([ADR-0015](0015-reconexion-recuperacion-y-salud-f1-5.md) §3 y §4). Mientras tanto, el log tiene un `connection_lost` y una continuidad pendiente, y una estrategia se detiene con ellos ([ADR-0026](0026-motor-de-senales-shadow.md) §4).
- **Sin reintentos ni plazos.** El cliente S3 no reintenta (`maxAttempts: 1`, `createS3Client` en `src/s3/object-store.ts`), y `ingest` abre los almacenes sin plazos (`openStores` en `src/cli/ingest.ts`), así que una petición colgada espera sin límite.

Lo medido. El agente leyó el 2026-12-11, con su acceso de solo lectura (runbook de ingesta, «Acceso del agente»), las incidencias `persistence_unavailable` del registro operativo de cada log que sigue en producción: el 3 al 8 de R_100 y el 1 al 4 del oro. La primera es del 2026-11-09 a las 14:00 UTC, y la última, del 2026-12-11 a las 04:46 UTC.

- **491 incidencias**, 485 en `raw_object_write` y 6 en `source_event_index`. Sus motivos: `ServiceUnavailable`, `InternalError`, `ECONNRESET` y `Unknown`, todos de R2 o de la red. Las 6 de `source_event_index` tienen `InternalError` o `Unknown`: el código registra con esa etapa también una lectura de los almacenes que falla al volver a abrir el log (`#reopenLog` y la reparación del cierre, en `RawFirstIngestor`), así que vienen de R2 durante una reapertura, no de una fila del índice. Ninguna fue `object_verification_failed`, es decir, ningún objeto guardado tuvo otros bytes.
- **Lo que dura cada una**, de la condición abierta a la resuelta, con la reconexión incluida: como mucho 139,3 s (log 2 del oro), y su percentil 99, entre 14,0 y 96,5 s según el log. Muchas vinieron seguidas: la siguiente llegó a menos de 60 s en 52 de las 121 del log 2 del oro, del 2026-12-01 al 2026-12-04, y en 48 de las 114 del log 6 de R_100, del 2026-12-01 al 2026-12-06.
- **Lo que cuesta cada fallo con la conexión abierta**: unos segundos sin ticks en vivo, una reconexión y una historia pedida a Deriv. El hueco del 2026-11-30 que trata ADR-0029 no vino de R2: esos logs no tienen ninguna `persistence_unavailable` antes del 2026-12-01. Pero un fallo de R2 seguido de una historia que Deriv no entrega dejaría el mismo hueco.

## Decisión

### 1. Qué se reintenta

La escritura del objeto de un evento del log y la del objeto de un segmento que se cierra, las dos de `raw_object_write` (`writeVerified` en `SourceEventLog.append` y `SourceEventLog.close`), en las sesiones en vivo de `ingest`. Se reintenta cualquier error salvo los de una relectura que encuentra otros bytes, `object_verification_failed` u `ObjectReadError` con `too_large`, porque son problemas de integridad, que no se reintentan (ADR-0004 §12).

Es seguro por dos motivos:

- **Nada cambió todavía.** Las dos escrituras van antes de la fila del índice, del cierre del segmento y de lo que la instancia guarda en memoria, así que un intento fallido no deja la instancia distinta de lo durable, y no hace falta volver a abrir el log.
- **Repetir no escribe dos veces.** La clave del objeto es el SHA-256 de sus bytes, y la escritura lleva `If-None-Match: *`. Si un intento anterior sí guardó el objeto, el siguiente recibe 412, o 409 con `ObjectLockedByBucketPolicy` (ADR-0018 §10), y `writeVerified` lo relee y compara sus bytes. Un resultado ambiguo sigue sin contar como durable: solo cuenta la relectura verificada (ADR-0004 §12).

No se reintentan:

- **El índice** (`source_event_index`). Su fallo puede haber confirmado la fila, y solo volver a abrir el log lo sabe (ADR-0005 §4), así que sigue como hoy. Tampoco las lecturas de una reapertura, que ya se repiten con cada reconexión.
- **Las demás escrituras**: el catálogo, los lotes, la publicación, el punto de control, el cursor y el latido, que tienen sus propias reglas.

### 2. La espera

- **Los intentos.** Contados desde el primer fallo: a los 1, 3, 7, 15 y 31 s, y después cada 30 s, a los 61, 91 y así hasta los 271 s. Si un intento sigue en curso a la hora del siguiente, el siguiente sale al terminar.
- **Cada intento con plazo.** Cada intento entero, también el primero, la escritura y su relectura con el cuerpo, tiene 10 000 ms, el plazo por petición de `data:health` (`HEALTH_REQUEST_TIMEOUT_MS`, en `src/runtime.ts`), con una señal que lo corta, también mientras llega el cuerpo, como la `readSignal` de `S3ObjectStore`. Los plazos del cliente S3 no bastan: solo cubren cada petición hasta sus cabeceras (`S3ObjectStoreOptions`, en `src/s3/object-store.ts`). Un intento cortado falla y se reintenta. Así, una escritura que hoy se confirma en más de 10 000 ms, sin incidencia, abrirá una `persistence_unavailable` y pondrá la salud en `paused` hasta que se resuelva su condición (§3). Se acepta: sin el plazo, una escritura colgada no termina nunca, y una de más de 10 s ya deja la captura parada ese tiempo. Las demás peticiones de `ingest`, a R2 y a PostgreSQL, siguen sin plazo: una consulta del índice que vence sería otro resultado ambiguo.
- **El tope.** 300 000 ms desde el primer fallo, más del doble de la incidencia más larga medida, que incluía la reconexión (139,3 s). Al llegar al tope sale un último intento, aunque no le toque por la agenda, para que R2 pueda volver hasta el final de los 5 minutos; si a esa hora hay uno en curso, ese es el último. Con su plazo, la espera termina como mucho a los 310 000 ms.
- **Antes del tope**, la espera termina si la cola llega a su límite (ADR-0012 §4), si se pierde el bloqueo o si la sesión se para, por un despliegue o por un corte forzado del log, el de las 24 horas ([ADR-0018](0018-sistema-de-datos-en-produccion.md) §6). Un cierre de Deriv no la termina: la conexión ya no recibe nada, y lo que esperaba en la cola, con su cierre al final, se escribe en orden si R2 vuelve dentro del tope.
- **Sin corte durante la espera.** Mientras dura, el log no cuenta como en el momento limpio que pide el corte (ADR-0018 §6), igual que hoy cuando ha fallado y la sesión no da su vista (`LogCutWatch`, en `src/log-cut.ts`): el corte se vuelve a mirar en el sondeo siguiente. Así el log no termina con un `connection_lost` por la espera.

### 3. Mientras espera

- **La entrada sigue abierta.** El socket no se cierra y el keepalive sigue mandando su `ping`. Cada frame entra en la cola con la hora a la que llegó, en su orden, como hoy.
- **Nada sale antes de ser durable.** Ningún tick llega al sink ni se interpreta ninguna respuesta antes de que su frame sea durable (ADR-0005 §4; ADR-0012 §5, «Raw primero»).
- **El plazo de una petición termina cuando llega su respuesta.** Los 15 000 ms de ADR-0012 §5 se cumplen cuando el transporte recibe una respuesta con su `req_id` y el `msg_type` que espera, aunque todavía no sea durable. La respuesta se interpreta después, cuando lo es. Vale para cada petición, también para cada página de `ticks_history` (ADR-0015 §4). Sin esto, la respuesta al `ping` que espera en la cola cerraría la conexión con `timeout` a los 15 s.
- **El registro y la salud.** El primer fallo registra una incidencia `persistence_unavailable`, `critical`, con la etapa `raw_object_write` y su motivo, como hoy, y abre su condición, así que `data:health` da `paused` mientras dura la espera ([contratos de dominio](../contratos-de-dominio.md), «Semántica ejecutable de reglas 1.0.0»). Es una incidencia por espera, no por intento. Cada intento que falla deja en stderr una alerta saneada, `raw_object_write_retry`, con el número del intento y el motivo, nunca el mensaje del error. La condición la resuelve, con `persistence_restored`, el primer evento durable con una hora posterior a la de la apertura, como exigen el registro y `validateConditionCausality` (contratos de dominio, «Registro operativo de persistencia y límites»): normalmente, el primer frame que llegó durante la espera, que se escribe después de los anteriores. El que falló y los demás eventos de antes de la apertura quedan durables sin resolverla. Hoy la resuelven el cierre reparado o el `ConnectionOpened`, que se escriben después del fallo.
- **El latido** sigue guardando cuántos frames esperan en la cola y cuántos bytes ocupan (ADR-0015 §6), así que la espera se ve también ahí.

### 4. Si no se confirma

Si falla el último intento del tope, o si la espera termina antes (§2), la escritura cuenta como no durable y la captura sigue el camino de hoy: invalida la instancia del log, cierra la entrada, vacía la cola y cierra el socket. Con el tope, la cola llena o el bloqueo perdido sin que otro proceso lo tenga, la sesión repara después el cierre (`close_not_recorded`), vuelve a conectar y pide la historia (ADR-0004 §12; ADR-0015 §3 y §4). Si el bloqueo lo tiene otro proceso, la sesión termina con `source_lock_taken`, como hoy (ADR-0018 §4): el otro es el escritor. Con una parada, la sesión termina como hoy cuando se para con un fallo: el cierre lo repara el próximo arranque en ese log, o queda sin él si el log ya se cortó (ADR-0015 §3; ADR-0018 §6). No registra otra `persistence_unavailable`: la de §3 sigue abierta hasta que la resuelva un evento durable, como hoy. La cola llena registra además su `source_limit_exceeded` (ADR-0012 §4).

### 5. Lo que no cambia

- **Los contratos, las reglas, los perfiles y el conector.** `connector_version` sigue en `deriv-options-ws-1.1.0`: lo que se pide a Deriv, sus límites y su plazo de 15 000 ms son los mismos. Solo cambia cuándo deja de contar ese plazo y que una escritura se repite, así que se aplica la misma lectura de ADR-0012 §1 que ADR-0029 §5.
- **El log.** Una espera que termina bien deja los mismos eventos que sin el fallo, en el mismo orden y con su hora de recepción. No deja `ConnectionClosed`, `connection_lost` ni continuidad pendiente. La incidencia queda en el registro operativo, que no entra en los datasets (contratos de dominio, «`HealthReport`»).
- **El vector `test-vectors/market-data/v1`.** `persistence_fault_armed` hace fallar una sola operación y se consume una vez. El vector fija lo que pasa con una escritura que no se confirma: ni evento, ni tick, y salud `paused` con `close_connection_then_recover`. El worker lo reproduce con el reintento apagado, y el reintento tiene sus propias pruebas (§7). El vector no cambia, y los contratos de dominio lo dicen en «Oráculo inicial».
- **El cliente S3.** Sigue sin reintentos propios (`maxAttempts: 1`): los de esta ADR son del worker y solo en las escrituras de §1, donde repetir no cambia nada.
- **La memoria.** La cola conserva sus límites, ADR-0004 §7 y ADR-0012 §4: como mucho 33 554 432 bytes por conexión, como hoy, y con los dos símbolos, dos colas. En 5 minutos esperan unos 300 frames del oro, que manda un tick por segundo, y unos 150 de R_100. La memoria de `ingest` no se vuelve a medir: el máximo posible de la cola es el de hoy, y con dos sesiones `ingest` llegó a 135,6 MiB ([evidencia de memoria de F2.5b](../../operacion/evidencia-memoria-f2-5b.md)).

### 6. Seguridad y costo

- **Seguridad.** No hay credenciales, permisos ni datos nuevos. El plazo de §2 es el que ya usan `data:health` y la retención.
- **R2.** Cada intento es una escritura de clase A, y si llega a escribir, dos lecturas de clase B que la verifican ([ADR-0016](0016-alojamiento-del-sistema-de-datos.md), «Consecuencias»). En 5 minutos caben unos 15 intentos, con el último del tope. Hoy, cada fallo vuelve a abrir el log, con dos lecturas por cada evento del segmento abierto, y escribe el cierre, la apertura, la suscripción y la historia. Con el reintento, un fallo que se resuelve dentro del tope no hace nada de eso, así que el costo baja un poco.
- **Deriv.** Menos reconexiones y menos historias pedidas.
- **El plan de Fase 2 (§11)** no cambia.

### 7. Secuencia de entrega

1. Esta ADR, con su puntero en las decisiones vigentes y en `PROJECT_STATUS.md`.
2. El código en `apps/market-data-worker`: el reintento de §1 y §2 en las escrituras del log, con el plazo de cada intento, el corte que no se decide durante una espera, el plazo de cada petición al recibir su respuesta (§3), la incidencia, su resolución y la alerta, y el runbook de ingesta. Sus pruebas salen de esta ADR:
   - la espera con un reloj inyectado: los intentos a 1, 2, 4, 8 y 16 s, después cada 30 s, y el último al llegar al tope, a los 300 000 ms, o el que está en curso a esa hora;
   - una escritura que falla y después se confirma: sin cierre ni reconexión, los frames de la cola en su orden y con su hora de recepción, los ticks solo después de ser durables, una sola incidencia y su condición resuelta por el primer evento durable;
   - un intento que guardó el objeto y falló al releerlo: el siguiente recibe 412 o 409 con `ObjectLockedByBucketPolicy`, lo verifica y sigue;
   - `object_verification_failed` y un fallo del índice, que no se reintentan y siguen el camino de hoy;
   - el tope, la cola llena, el bloqueo perdido, con otro proceso que lo tiene y sin él, y la parada durante la espera, que siguen el camino de §4;
   - el corte, que no se decide durante una espera y sí al terminar;
   - un intento cortado por su plazo mientras llega el cuerpo de la relectura;
   - la respuesta al `ping` y una página de `ticks_history` que llegan durante la espera, sin cerrar la conexión;
   - el vector de fallo de persistencia, con el reintento apagado;
   - en integración, el almacenamiento de objetos parado unos segundos durante la ingesta: `paused` y después `healthy`, sin reconexión.

## Consecuencias

- Un fallo de R2 de menos de 5 minutos ya no corta la conexión ni pide historia, y el log no tiene `connection_lost` ni continuidad pendiente por él. Ninguna historia de Deriv que falle puede dejar ahí un hueco.
- Los ticks de la espera quedan durables tarde, como los de una historia recuperada. El motor `shadow` ve el retraso con su reloj, y la estrategia se detiene por datos viejos (ADR-0026 §2 y §4). El backtest no lo ve: el log no guarda cuándo quedó durable cada evento. Esa hora solo consta en la incidencia del registro operativo y en las alertas de stderr.
- Con un fallo más largo que el tope, todo queda como hoy, pero 5 minutos más tarde, y con la conexión abierta durante ese tiempo.

## Alternativas descartadas

- **Guardar los frames en el disco local y subirlos después.** Cambia qué cuenta como durable, porque un disco local se pierde con el servidor, y pide otra ADR de persistencia.
- **Que el cliente S3 reintente** (`maxAttempts` mayor que 1). Reintentaría también lecturas y escrituras de otros procesos con otras reglas, sin el tope de §2 ni la incidencia de §3.
- **Reintentar también el índice.** Su resultado puede ser ambiguo, y saberlo pide releer el log, que es lo que ya hace el camino de hoy.
- **Esperar sin tope.** Con una conexión que Deriv cerró, la cola ya no crece, y nada terminaría la espera.

## Condiciones de revisión

- Si los fallos de R2 duran más que el tope a menudo, se revisan el tope y los intervalos con lo medido.
- Si una espera llena la cola, se revisa el tope frente a sus límites.
- Si el motor `shadow` necesita saber cuándo quedó durable cada evento para reproducir sus decisiones, se revisa §5 con una versión del log.

## Referencias verificadas

- Las 491 incidencias, sus etapas, sus motivos y sus duraciones: leídas por el agente el 2026-12-11 hacia las 09:15 UTC en `operational_incidents` y `operational_conditions` de los esquemas `buoh_log_000003` a `buoh_log_000008` y `buoh_frxxauusd_log_000001` a `buoh_frxxauusd_log_000004`, en una transacción de solo lectura.
- El código citado, en `main` el 2026-12-11, después del PR #236.
