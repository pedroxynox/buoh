# @buoh/signal-engine

El motor de señales `shadow` de [ADR-0026](../../docs/arquitectura/adr/0026-motor-de-senales-shadow.md) (F2.9): el núcleo, del PR 3a de su §13, y el servicio que lo corre sobre la captura, del PR 3b1. Sigue las versiones `active` en `shadow` sobre la captura de su símbolo, con la vista de cada instante y el anfitrión del backtest (ADR-0024 §2 y §3), y da cada entrada y cada decisión como filas de su cadena (`ShadowInput` y `ShadowDecision`), cada señal (`SignalEvent`) y el estado de cada minuto (`ShadowEngineStatus`), los contratos de `packages/contracts/src/shadow.ts`. No está desplegado.

El núcleo (`@buoh/signal-engine`) no lee la red, la base ni el reloj: quien lo corre le da cada evento del log con los bytes de su objeto, cada segmento cerrado, cada registro de los lotes, cada acción del registro de la API y la hora de su reloj, y escribe lo que sale antes de seguir. Lo corre el servicio (`@buoh/signal-engine/servicio`, PR 3b1): lee cada evento con una sola petición `GetObject` por la ruta `lectura` del worker, consulta `source_event_index` cada 500 ms, pasa al log siguiente en el corte, guarda cada salida en las tablas de `buoh_senales` en una transacción, con el bloqueo `buoh:senales`, y arranca desde su último estado. El registro de estrategias, el arranque de cada versión, los logs de los lotes y la entrada del servicio llegan con el PR 3b2.

El motor no lee la salud que guarda `buoh-operaciones` ni ejecuta `data:health`: el estado de los datos de cada decisión sale de la vista, en el mismo evento (ADR-0026 §2). El núcleo no trae ningún cliente de red, y el servicio solo los de PostgreSQL y R2, ninguno de WebSocket ni de bróker: `test/no-network.test.ts` lo comprueba sobre el JavaScript compilado.

## Lo que hay

- **La secuencia** (`sequence.ts`, §2): la vista del log activo de un símbolo, evento a evento en el orden del índice, desde el segmento 0. Comprueba el tamaño y el SHA-256 del objeto de cada evento con su fila, y que su línea es el source event JCS de su fila; en cada segmento cerrado, el número de eventos y el hash lógico de lo aplicado y, si sus versiones coinciden, el estado vivo contra su `LiveDerivationCheckpoint`. Al empezar un log, la vista del anterior da lo que retenía con el instante del primer evento del nuevo.
- **La versión** (`version.ts`, §3 a §6): su anfitrión, con el evaluador dentro, y su cadena. Guarda cada entrada antes de aplicarla: el paso del tiempo en cada plazo con sus clases (`deadlineClasses` de `packages/strategy-sdk`), los registros de los lotes que le tocan (`hostRecordApplies`), las acciones de la API, los incidentes de integridad y la falta del motor. Las omisiones seguidas con la misma causa van en una fila, y cada `entrar` y cada fila de omisiones de `entrar` dan su señal. El reloj del motor pasa un plazo 1000 ms después de cumplirse (`CLOCK_MARGIN_MS`).
- **El motor** (`engine.ts`): las secuencias y hasta 10 versiones, la activación con su arranque, el reinicio, que vuelve a aplicar lo durable y compara cada fila con la registrada antes de guardar la falta del motor, el estado guardado, en JSON, y el estado de cada minuto.
- **Las señales** (`signals.ts`): `isSignalCurrent`, que nunca da por vigente una señal vencida (`F2-SIGNAL-001`).
- **La captura** (`capture.ts`): el log activo de cada secuencia, el perfil de cada log, las filas del índice, cada segmento cerrado con su punto de control y el objeto de cada evento.
- **Las tablas** (`store.ts`): las filas de la cadena, las señales, el estado de cada minuto y el estado del motor, en `buoh_senales`, con el rol del motor, que solo inserta y lee.
- **El bloqueo** (`lock.ts`) y **el servicio** (`service.ts`), que lee, aplica y guarda, y arranca desde el último estado.

Lo que deciden los PR 3a y 3b1 sobre lo que ADR-0026 no decía está en sus precisiones de §13.

## Pruebas y memoria

Desde la raíz: `pnpm run test`, que lo construye antes. Las pruebas no usan red ni reloj real: el log, el reloj y el temporizador son falsos. `pnpm run test:integration` corre también `integration/`, contra PostgreSQL y el almacenamiento S3-compatible locales (`infra/compose.yaml`): la lectura con una petición, el servicio con su cadena, el reinicio y el corte de log, las tablas append-only, que crean las pruebas hasta el PR 4, y el bloqueo. `test/equivalence.test.ts` corre el backtest de `apps/backtest` sobre datasets sintéticos y comprueba que el motor, sobre el mismo log y sin entradas distintas, da sus mismas decisiones.

`scripts/evidencia-f2-9/medir-memoria-senales.mjs` mide su memoria con 10 versiones de los dos símbolos y las dos vistas en el techo de lo retenido, con los tamaños de V8 de `buoh-senales` (§10).
