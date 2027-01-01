# ADR-0033: Las búsquedas en velas hasta `shadow`: buscar en velas y confirmar en ticks

- **Estado:** Aceptada
- **Fecha:** 2026-12-31
- **Ámbito:** Fase 2, F2.8: la búsqueda honesta (`F2-SEARCH-001`), la evaluación (`F2-EVAL-001`) y la auditoría de lo que registra el motor (`F2-AUDIT-001`). Amplía `research/python`, `apps/api`, `packages/contracts` y `apps/web`, que ya están en el corte del [plan de Fase 2](../../plan/fase-2-laboratorio-y-bot-shadow.md) (§6), con sus vectores en `test-vectors/`, sin dependencias nuevas.
- **Decisores:** Propietario de buoh (que las búsquedas en velas puedan llegar a `shadow` buscando en velas y confirmando en ticks, con la prueba fuera de muestra y `shadow` en ticks, decidido el 2026-12-30), a propuesta de la dirección técnica (lo demás, también medir antes cuánto se parecen las velas de Deriv y las de buoh).
- **Precisa:** [ADR-0022](0022-modelo-de-estrategia.md) §2, con la versión en ticks de una finalista en velas (§2); [ADR-0023](0023-motor-de-investigacion.md) §5, con las rutas, las tablas y las acciones de auditoría de la confirmación (§3 y §4), §6, con su congelación (§6) y dónde van las listas de las búsquedas en velas del oro (§1), §7, con la medición en `permanente/` (§7), y §14, con su repetición (§4); [ADR-0024](0024-semantica-del-backtest.md) §10, con el registro de las repeticiones en ticks (§4); [ADR-0025](0025-protocolo-estadistico.md) §3, con la familia de una finalista confirmada (§5), §5, con su congelación (§6), y §11, con su informe de evidencia (§6); y [ADR-0027](0027-panel-del-motor.md) §1, punto 2, con la fase de la confirmación (§8). Con su PR 1a, también ADR-0023 §5 y [ADR-0019](0019-api-cuentas-y-auditoria.md) §6, con la ruta de los datasets de la medición (§7, «Los datos»).

## Resumen para el propietario

- **Qué decide.** Una búsqueda del oro en las velas de Deriv podrá llevar una estrategia a `shadow`. Sus finalistas se vuelven a medir, con las mismas reglas y los mismos filtros, en las velas que buoh arma con los ticks del oro, y solo se congela la que pasa ahí. La prueba fuera de muestra y `shadow` siguen en ticks, como hoy.
- **Primero, medir.** Antes del código, el motor mide cuánto se parecen las velas de 1 minuto de Deriv y las de buoh, y cuántas entradas de las finalistas se mantienen al cambiar de velas, solo en entrenamiento, para no mirar antes la validación. Si se mantienen menos de la mitad, te lo presento antes de seguir, con la otra opción: capturar en vivo las velas de Deriv.
- **Lo honesto.** La confirmación se registra en la API antes de medir y mide todas las finalistas. Sus mediciones cuentan junto con las de la búsqueda en velas, así que pasar es algo más difícil, no más fácil.
- **Costo.** Ningún dinero nuevo. Cada búsqueda del oro en velas tarda más en el VPS del motor: unas horas en medir sus finalistas en ticks, y la repetición en ticks de las que pasan la muestra mínima, que sustituye a la repetición en velas. La medición da la cifra.
- **Riesgo.** No toca dinero real, ni llaves, ni permisos nuevos: la credencial del motor suma dos rutas para registrar la confirmación y amplía las de sus repeticiones y su familia. Desde el PR 1a suma también una de lectura, la de los datasets de la medición (§7). Solo sirve para el oro. Los dos encargos que terminaron con `internal` el 2026-12-30 tenían finalistas en velas armadas con ticks: el código del motor no empieza sin saber por qué.
- **Qué apruebas al fusionarla.** Todo lo de arriba y el orden de sus cuatro PR (§9). El 2026-12-31 elegiste partir el PR 1 en dos, 1a y 1b, y son cinco.

## Contexto

El 2026-12-30 el propietario pidió que el motor pueda congelar búsquedas en velas, y eligió buscar en velas y confirmar en ticks: «prefiero buscar velas y confirmar en ticks» ([decisiones vigentes](../../gobierno/decisiones-vigentes.md), «La búsqueda y la agenda del motor»). El agente le había explicado los límites: solo sirve para el oro, y las velas de Deriv y las de buoh no son idénticas. El 2026-12-31 pidió que esta ADR siga esa elección, «y solo se congela lo que pasa ahí, con la prueba fuera de muestra y shadow en ticks», y que proponga medir antes cuánto se parecen las velas de Deriv y las de buoh (decisiones vigentes, «Las búsquedas en velas hasta `shadow`»).

Hoy una búsqueda en velas solo da hallazgos. Una estrategia sobre `deriv_candles` no va a `shadow`, porque el motor `shadow` lee ticks y el backtest tiene que ver los mismos datos (plan §4.1; ADR-0022 §2), y el motor no congela nada de ella (ADR-0023 §6). El código lo hace cumplir: `filters_apply` en `research/python/buoh_research/freeze.py` solo da por congelable una búsqueda sobre ticks de un mercado en vivo, y el contrato de `ResearchCandidateFreeze` rechaza otra definición.

Una estrategia sobre ticks puede usar velas de 1, 5, 15 y 60 minutos que arma buoh con sus ticks, y una sobre `deriv_candles`, las de 1 minuto de Deriv y sus agregados de 5, 15 y 60 (ADR-0022 §2). Las temporalidades de una búsqueda en velas existen también en ticks. Lo que cambia al pasar de unas a otras:

- **El precio.** Deriv arma sus velas con sus ticks, y buoh, con los que captura o descarga. Nadie ha medido cuánto difieren. La historia de velas de los siete mercados tiene 392 `candle_missing` ([evidencia de F2.5b](../../operacion/evidencia-mercados-f2-5b.md), «Lo descargado: la historia»), y buoh no arma vela en un intervalo sin ticks.
- **El instante y la entrada.** Con las velas de Deriv, la estrategia decide al fin de cada vela y entra con la apertura de la siguiente, sin latencia: entrar y salir al precio del instante de la decisión es una aproximación optimista, que el resultado declara (`deriv_candles_decision_price`), y un stop loss o un take profit se mide dentro de la vela ([ADR-0024](0024-semantica-del-backtest.md) §6). Con las de buoh, decide con el primer tick de un intervalo posterior (ADR-0022 §2) y entra con un tick, después de la latencia (ADR-0024 §6).
- **Los plazos.** Con las velas de Deriv, el evaluador no aplica la caducidad de la señal (ADR-0023 §14, precisión de la búsqueda del oro en velas con sube/baja); con ticks, sí.

La agenda de la versión 1.1.0 del motor empieza con dos búsquedas del oro en velas, `oro-velas-sube-baja-hasta-2026-12-28` y `oro-velas-multiplicadores-hasta-2026-12-28`, con 7 días de arranque, 270 de entrenamiento y 90 de validación, del 2025-12-26 al 2026-12-28 (ADR-0023 §14, precisión del PR de la búsqueda y la agenda). La historia de ticks del oro empieza el 2025-11-28 y llega hasta su captura en vivo (evidencia de F2.5b), así que cubre ese período. (Precisión del PR de las búsquedas del oro en velas de 1 minuto.) Desde ese PR, delante de esas dos van `oro-velas-1m-sube-baja-hasta-2026-12-28` y `oro-velas-1m-multiplicadores-hasta-2026-12-28`, con el mismo período y solo las velas de 1 minuto (ADR-0023 §14, precisión de ese PR). Si una de ellas es la primera de velas de la 1.1.0 que termina y la medición de §7 se hace en su primer intento, cuenta las entradas que se mantienen solo con sus finalistas de 1 minuto, como aceptó el propietario el 2026-12-31 ([decisiones vigentes](../../gobierno/decisiones-vigentes.md), «Las búsquedas del oro en velas de 1 minuto»).

En la repetición de `sha256:b70850da…`, los dos encargos que terminaron sin resultado, con `internal`, son los únicos de sus seis primeros con una finalista en velas de 5 minutos armadas con los ticks, y la causa no se sabe (ADR-0023 §14, precisión del PR de la repetición). Confirmar en ticks es repetir justo estrategias así.

## Decisión

### 1. Qué es la confirmación

La confirmación de una búsqueda en velas mide otra vez sus finalistas en ticks, con su versión en ticks (§2), y es el único camino de una búsqueda en velas a una congelación.

- **De qué búsquedas.** De las del oro (`frxXAUUSD`) sobre `deriv_candles`, de la versión 1.1.0 del motor o posterior, con su resumen registrado, que podrían congelar salvo por su mercado y sus filtros: la PBO hasta 0,5, todos sus controles calculados, los estadísticos de su familia listos y nada que detenga la versión del motor, como un control que falla (`_eligible` en `freeze.py`). Sin eso, ninguna de sus finalistas se podría congelar, y la confirmación solo gastaría tiempo del VPS. Los otros seis mercados no tienen ticks, y R_100 no tiene velas de Deriv.
- **Cuáles.** Todas las finalistas de su serie del mercado, en su orden, sin elegir. Así la confirmación no elige con lo que la búsqueda vio en su validación en velas.
- **Cuándo.** Una vez por búsqueda, después de su resumen y antes de empezar la búsqueda siguiente de la agenda. Vale también para las búsquedas resumidas antes de que el motor tenga la confirmación, de la más antigua a la más nueva: sus finalistas ya están fijas y se confirman todas, así que confirmarlas después no deja elegir nada.
- **Las listas.** Una búsqueda así tiene finalistas que se pueden congelar, así que sus listas van a `permanente/` y no vencen (ADR-0023 §6 y §7). Las de las búsquedas resumidas antes del PR 4 están en `temporal/`, porque hoy solo van a `permanente/` las de las búsquedas en ticks (`_location` en `research/python/buoh_research/service.py`): antes de registrar su confirmación, el motor las copia a `permanente/`, comprobadas por su hash. El resumen de la búsqueda, que es append-only, sigue diciendo `temporal`; la ubicación de la copia la registra la confirmación (§3). Una cuyas listas ya vencieron no se confirma.
- **La versión.** La confirmación registra la versión del motor y el commit con los que corre, y sigue ADR-0023 §9 como la repetición de su búsqueda, también tras un reinicio.

### 2. La versión en ticks de una finalista

La versión en ticks es la misma definición con dos cambios en `market`: `data` pasa de `deriv_candles` a `ticks`, y el perfil de calidad (`quality_profile_id` y `quality_profile_sha256`) pasa a ser el de la secuencia en vivo del oro, el que declaran las búsquedas del oro en ticks. Todo lo demás queda igual: la temporalidad, los indicadores, las reglas, el contrato, la posición, las señales, la antigüedad de los datos y el origen, que sigue siendo la búsqueda en velas con el número de la finalista.

La estrategia se evalúa como cualquier estrategia sobre ticks: decide con el primer tick de un intervalo posterior, la caducidad de la señal se aplica, y una vela que se solapa con un intervalo sin datos registrados dentro del horario no decide (ADR-0022 §2). Entra con un tick después de la latencia, y la variante de 2000 ms y la de `cost_scale` 1,5 de ADR-0025 §4 se miden con ticks. Esas diferencias son justo lo que mide la confirmación.

La conversión es una función pura, en Python y en TypeScript, con vectores compartidos en `test-vectors/` que fijan la salida y su huella para cada temporalidad y tipo de contrato. Las velas de Deriv y las de buoh no se mezclan en ninguna serie (ADR-0021 §4).

### 3. El registro antes de medir

Antes de medir nada en ticks, el motor registra la confirmación en la API, como una búsqueda (`F2-SEARCH-001`):

- **`ResearchConfirmationSpec` 1.0.0**, con `POST /api/v1/investigacion/confirmaciones`: la búsqueda en velas; los números de las finalistas que confirma; la serie de ticks del oro, con el mismo período, las mismas ventanas, los mismos costos y la misma latencia que la búsqueda; `validation_finalists`, el número de finalistas; la ubicación de las listas de la búsqueda en `permanente/`; y la versión del motor con su commit.
- **Lo que comprueba la API.** El contrato; que la búsqueda en velas es del oro sobre `deriv_candles`, de la versión 1.1.0 o posterior, con su resumen registrado, su PBO hasta 0,5 y sus controles calculados, sin fallar; que los números son todas las finalistas de su serie del mercado, en su orden; que las listas están en `permanente/`, con el hash de cada manifiesto que trae el resumen de la búsqueda; y que datasets publicados y verificados de ticks del oro cubren el período (`datasets_not_covered`). Devuelve el conjunto de datasets con su hash, como al registrar una búsqueda (ADR-0023 §6). La guarda append-only en `buoh_api`, con su hash JCS, su hora y su entrada de auditoría, `research_confirmation_registered`, del motor, con el motivo `registered`. Cada búsqueda en velas tiene como mucho una: repetir la misma devuelve la registrada, y una distinta se rechaza (`already_confirmed`).
- **La credencial** del motor suma esta ruta y la del resumen (§4), con sus mismos límites: cada confirmación cuenta en las 20 búsquedas registradas al día (ADR-0023 §5). Amplía también dos rutas que ya tiene: la de los backtests y la de la familia (§4 y §5).

### 4. La medición y la repetición en ticks

- **La medición.** El motor mide con su evaluador de Python cada versión en ticks en entrenamiento y en validación, sobre la serie del conjunto registrado, por partes y con su techo de memoria (plan §4.4), como mide las finalistas de una búsqueda en ticks. Cada medición en validación cuenta como una prueba. La medición tiene un tope de 12 horas; al llegar a él, termina como interrumpida con lo que midió, y no se congela nada de ella.
- **El resumen.** `ResearchConfirmationSummary` 1.0.0, con `POST /api/v1/investigacion/confirmaciones/{id}/resumen`: de cada finalista, su métrica principal y sus operaciones en entrenamiento y en validación, la huella de su versión en ticks y la de sus decisiones; los estadísticos suficientes de entrenamiento y de validación, como el resumen de una búsqueda (ADR-0025 §3); la duración; y el entorno. Las filas van en el propio resumen, así que la API recalcula los estadísticos desde ellas, con aritmética entera exacta, y uno que no coincide deja la confirmación inconsistente, como una búsqueda. Su entrada de auditoría es `research_confirmation_summarized`, con `completed` o `interrupted`.
- **La repetición.** `apps/backtest` repite las versiones en ticks con las reglas de la repetición (ADR-0023 §14, precisión del PR de la repetición), donde «lo que midió la búsqueda» es lo que midió la confirmación, con una diferencia: la base solo se repite para las que pasan la muestra mínima en lo que midió la confirmación y para las 3 que pueden ser la de demostración. Una finalista sin esa muestra no se puede congelar (ADR-0025 §4), y la base de todas costaría más de un día: con los tiempos que estimó el PR de la repetición para una búsqueda en ticks de 187 días, por proporción de los días, en los 367 de estas búsquedas un encargo de la base de tres finalistas tardaría unas 1,6 horas, la base de 50 finalistas unas 27, y el encargo más largo, el de una finalista con 24 vecinas, unas 9,6, por debajo de las 12 de `buoh-backtest` (estimaciones del agente). Si ese encargo falla en un hilo y se repite en un solo recorrido, puede terminar con `timeout`, y vuelve sola cada finalista, como en una búsqueda en ticks.
- **El registro de las repeticiones.** `POST /api/v1/investigacion/backtests` acepta la repetición de una versión en ticks que cita su confirmación: la API comprueba que es la versión en ticks de una finalista de la búsqueda en velas, como en la congelación (§6), y que su serie es del conjunto de datasets de la confirmación, con su ventana dentro de las suyas.
- **La repetición en velas.** Desde el PR 4, una búsqueda del oro en velas que cumple §1 no repite sus finalistas en velas de Deriv: esa repetición no lleva a ninguna congelación, y la de ticks la sustituye. Las demás búsquedas en velas repiten como hoy, para sus hallazgos, y las resumidas antes del PR 4 ya repitieron en velas.

### 5. La familia de una finalista confirmada

La confirmación es una medición en ticks del oro, con la ventana de validación de su búsqueda en velas, así que cuenta en la familia de ticks del oro de ADR-0025 §3, con sus `validation_finalists`, como una búsqueda: desde que se registra, en la de cada congelación cuya validación se solapa con la suya (ADR-0025 §3, «Hasta cuándo»).

El Sharpe deflactado de una finalista confirmada usa la unión de dos familias: la de su búsqueda en velas, sobre `deriv_candles`, y la de su confirmación, sobre ticks. `N_val` suma las dos, sin contar dos veces ninguna búsqueda, y `V_val` es la mayor de tres varianzas: la de la unión, que sale de los estadísticos suficientes de todas, y la de cada familia sola. Las dos clases de datos son dos versiones de los mismos precios en los mismos días: probar contra la validación en velas de Deriv también es probar contra esos días. Así el umbral del Sharpe deflactado de una finalista confirmada nunca es más bajo que el que tendría con cualquiera de las dos familias sola. `GET /api/v1/investigacion/familias/{id}` da, con el identificador de una confirmación, esa unión y si algo está pendiente, para que el motor calcule sus filtros con las cifras de la API.

La PBO y los controles son los de la búsqueda en velas, que es donde se eligieron las finalistas; la confirmación no calcula ninguno. Una búsqueda en velas no tiene el control de R_100, que solo acompaña a las búsquedas del oro en ticks (ADR-0023 §6), así que una finalista confirmada pasa con la serie barajada como único control de su búsqueda. Es un límite que su informe dice.

### 6. La congelación y lo que sigue

- **La congelación** cita su confirmación, con un campo nuevo de `ResearchCandidateFreeze`, y trae la versión en ticks como definición. La API comprueba lo mismo que en una búsqueda en ticks (ADR-0025 §5), con estos cambios: que la búsqueda en velas tiene su resumen y su confirmación tiene el suyo; que la definición es la versión en ticks de una de sus finalistas, porque al devolverle los datos y el perfil de la búsqueda en velas da la huella de esa finalista (`not_a_finalist`); que la PBO y los controles son los del resumen de la búsqueda en velas; que las repeticiones que cita son de su confirmación; que ninguna búsqueda ni confirmación de las dos familias es inconsistente, falló o espera sus estadísticos; y que la ventana fuera de muestra no se solapa con las de la búsqueda en velas, que son también las de su confirmación.
- **La de demostración.** Si no pasa ninguna, puede congelarse como de demostración una finalista confirmada, con las reglas de siempre (`F2-SEARCH-001`; ADR-0025 §4), elegida con el Sharpe diario en validación que midió la confirmación.
- **Después**, la versión congelada es una estrategia sobre ticks como cualquier otra: la revisión técnica con su réplica (ADR-0025 §6), la prueba fuera de muestra en ticks (ADR-0025 §7), la aprobación del propietario (ADR-0025 §11) y `shadow` ([ADR-0026](0026-motor-de-senales-shadow.md)) no cambian.
- **El informe de evidencia** dice que la versión sale de una búsqueda en velas de Deriv confirmada en ticks, con las dos familias, y muestra su validación en velas de Deriv como contexto, marcada «no es evidencia».

### 7. Primero, medir cuánto se parecen

Antes del código de §1 a §6, el motor mide una vez cuánto se parecen las velas de Deriv del oro y las de buoh, y cuánto cambian las decisiones de sus finalistas, en cuanto hay una búsqueda del oro en velas de la versión 1.1.0 con su resumen:

- **Las velas.** En el período de la búsqueda del oro en velas de la versión 1.1.0 más reciente con su resumen, en 1, 5 y 15 minutos y dentro del horario: qué parte de las velas de Deriv tiene una de buoh con el mismo inicio, y al revés; en las que tienen pareja, qué parte tiene igual la apertura, el máximo, el mínimo y el cierre, y los cuantiles de la diferencia, en diezmilésimas del precio; y cuánto tarda el primer tick de un intervalo después del fin de la vela anterior, que es cuándo decide la estrategia con las velas de buoh.
- **Las decisiones, solo en entrenamiento.** De las finalistas de las búsquedas del oro en velas de la versión 1.1.0 con su resumen: qué parte de sus entradas en velas de Deriv tiene una en las de buoh, en la vela con el mismo inicio y con el mismo lado, y su resultado neto y sus operaciones en entrenamiento en las dos. La validación en ticks no se mira hasta que se registra la confirmación (§3).
- **El costo.** El tiempo y la memoria de armar las velas de buoh con un año de ticks del oro en el VPS del motor, para estimar lo que tarda una confirmación.

**Los datos** (precisión del PR 1a, que decidió el propietario el 2026-12-31). La serie de ticks del oro de ese período la pide el motor con `POST /api/v1/investigacion/datasets/seleccion`, que da los datasets publicados y verificados que la API registraría para una búsqueda con esa serie y ese período, con sus manifiestos, sin registrar nada. Hasta ese PR, el motor solo recibía la lista de los datasets, con sus huellas, al registrar una búsqueda (ADR-0023 §4), y ninguna búsqueda del oro en ticks registrada cubre el período de las búsquedas en velas. Registrar una para medir la haría entrar en la familia de ticks del oro (ADR-0025 §3), y leer los manifiestos de `buoh-captura` sin la lista de la API usaría datasets sin saber si están verificados. Las velas de Deriv salen del conjunto registrado de la propia búsqueda en velas. La ruta da los datasets de cualquier período, también de la validación: que la medición no mire las decisiones en validación lo hace cumplir su código, en el PR 1b, con sus pruebas, como el resto de §7.

**La medición** (precisión del PR 1b). La hace `buoh_research.candle_measurement`, que el ciclo corre una vez entre dos búsquedas (ADR-0023 §14, precisión del PR 1b de esta ADR), con la conversión de §2 en `buoh_research.tick_version`:

- **Las finalistas** son las definiciones de `permanente/estrategias/` cuyo origen es cada búsqueda medida, comprobadas por su SHA-256, que la repetición sube antes de registrar sus backtests (ADR-0027 §6). Solo la repetición escribe ahí, y solo las definiciones de las finalistas: de las vecinas no sube ni registra nada (ADR-0023 §14, precisión del PR 6b de ADR-0025). Si un número tuviera más de una definición, se toma la primera que se escribió, y un número cuyas dos más viejas tienen la misma hora no se mide. La medición dice cuántas tiene cada búsqueda en el registro del ciclo y cuántas encontró. La serie de velas de Deriv es la del conjunto registrado de la búsqueda, y la de ticks, la de la ruta del PR 1a, con las mismas secuencias de los lotes y los ticks del oro en lugar de sus velas; las dos se comprueban con sus hashes y se arman como las de una búsqueda.
- **Las velas** son las que el anfitrión cierra con cada serie, como las ve la estrategia, y cuentan las que caen enteras dentro de un intervalo del horario de su día. Una entrada va con la última vela que cerró en su instante o antes.
- **El costo** es un recorrido nuevo de los ticks del período de la búsqueda más reciente para armar sus velas de 1 minuto, con su duración, la memoria residente del proceso al empezar y la más alta en ese recorrido.
- **Lo que escribe**, sus campos y sus reglas están en los [contratos de dominio](../contratos-de-dominio.md), «La medición de las velas»: no es un contrato de `packages/contracts`, porque solo lo lee el agente, para la evidencia del PR 2. `below_half` dice si se cumple la condición de «Lo que decide», más abajo.

Corre en el VPS del motor, entre dos búsquedas, porque ahí están los datos y su lectura por partes; desde el día 8 de la mudanza, el agente lee la producción desde el VPS de producción ([ADR-0028](0028-produccion-en-un-vps-de-ovhcloud.md) §8), donde leer un año de ticks competiría con la captura. Escribe solo cifras agregadas en `permanente/`, en `buoh-investigacion`, que no vence y el agente lee con su token. La evidencia lleva esas cifras, sin ningún precio.

**Lo que decide.** Si, de todas las entradas en velas de Deriv de las finalistas medidas, menos de la mitad tienen una en velas de buoh en la misma vela y con el mismo lado, la confirmación descartaría casi todo: el agente detiene el PR 3 y le presenta al propietario la medición y la otra opción del 2026-12-30, capturar en vivo las velas de Deriv del oro, que cambia `shadow` y el costo. Si no, los PR siguen, y la duración medida entra en la estimación del PR 4.

### 8. Seguridad, costo y lo que no cambia

- **Seguridad.** Sin credenciales, tokens, permisos ni accesos nuevos. La credencial del motor suma dos rutas de registro, con sus límites, y nada de lo que registra aprueba una estrategia: solo la aprobación del propietario pasa una versión a `shadow` (plan §4.5). Desde el PR 1a suma también la ruta de lectura de §7, que da datasets como los que recibe al registrar una búsqueda, de cualquier período, y no escribe nada, con su límite de 60 peticiones por minuto. El motor ya puede leer esos datos en `buoh-captura` con su token de solo lectura (ADR-0023 §4); la ruta le da la lista de los verificados, con sus huellas.
- **Costo.** Ningún servicio nuevo, y el costo de producción no cambia. Cada búsqueda del oro en velas que cumple §1 suma en el VPS del motor su medición en ticks y la repetición en ticks de las que pasan la muestra mínima, y deja de repetir en velas (§4).
- **La sección Motor** muestra la fase nueva de la nota del motor, `confirmation`, en el camino de las fases de ADR-0027 §1, punto 2: en una búsqueda que cumple §1, después del resumen va la confirmación, con la medición y la repetición en ticks, en lugar de la repetición en velas, salvo en las resumidas antes del PR 4, que ya repitieron en velas. Cambia `ResearchEngineNote`; la sección Laboratorio, la confirmación de cada búsqueda en velas con sus filas.
- **No cambian** las búsquedas en ticks, la especificación y la identidad de ninguna búsqueda, `ENGINE_VERSION`, el evaluador y sus vectores, la paridad, la prueba fuera de muestra y el motor `shadow`.

### 9. Secuencia de entrega

Cada PR en su sesión de Kiro, desde `main`, uno detrás de otro, en el paso 7 de «Siguiente tarea autorizada» de `PROJECT_STATUS.md`:

1. **PR 1, la medición** (§7), en dos PR, como decidió el propietario el 2026-12-31 ([decisiones vigentes](../../gobierno/decisiones-vigentes.md), «La ruta de los datasets de la medición»):
   - **PR 1a, la ruta de los datasets** (§7, «Los datos»), en `packages/contracts` y `apps/api`: `POST /api/v1/investigacion/datasets/seleccion`, con `ResearchDatasetQuery` y `ResearchDatasetSelection`. Se despliega en producción antes del PR 1b.
   - **PR 1b, la medición**, en `research/python`, con la conversión (§2) en Python y sus vectores, y el cliente de la ruta del PR 1a. Llega al VPS del motor entre búsquedas, sin `preparar.sh`, y corre una vez, en cuanto hay una búsqueda del oro en velas de la versión 1.1.0 con su resumen y, desde el PR de las cotizaciones con ceros finales, con definiciones de finalistas (ADR-0023 §14, precisión de ese PR).
2. **PR 2, la evidencia de la medición**, en `docs/operacion/`, con la regla de §7: sigue el PR 3 o, si se detiene, la decisión del propietario, con sus palabras y su fecha. (Precisión del PR 2.) La [evidencia](../../operacion/evidencia-medicion-de-las-velas.md) da un 98,7 % de las entradas mantenidas, así que sigue el PR 3.
3. **PR 3, los contratos, la API y la web** (§3 a §6 y §8): `ResearchConfirmationSpec`, `ResearchConfirmationSummary`, el campo de la congelación y la fase de la nota, en `packages/contracts`; las dos rutas, su migración, los backtests de la confirmación, la familia unida, la congelación y el informe de evidencia con su contrato, en `apps/api` y `packages/contracts`; la conversión en TypeScript con los vectores del PR 1; y la sección Motor y el Laboratorio, en `apps/web`. Se despliega en producción antes del PR 4.
4. **PR 4, la confirmación en el motor** (§1, §2, §4 y §6), en `research/python`. No empieza sin saber la causa de los dos encargos con `internal` de la repetición de `sha256:b70850da…`; si es del código, su arreglo va antes, en este PR o en uno propio. Llega al VPS del motor entre búsquedas, sin `preparar.sh`, y confirma desde entonces las búsquedas que cumplen §1, también las resumidas antes.

### Relación con ADR anteriores

- ADR-0022 §2 sigue: una estrategia sobre `deriv_candles` no va a `shadow`. Lo que puede ir es su versión en ticks (§2), que es una estrategia sobre ticks.
- ADR-0023 §6, «La congelación», sigue para las búsquedas en ticks; la de una búsqueda en velas pasa por su confirmación (§6), y sus listas van a `permanente/` (§1). ADR-0023 §5 suma las dos rutas, sus tablas y sus dos acciones de auditoría (§3 y §4). ADR-0023 §14, en la repetición, sigue para las búsquedas en ticks; la de una confirmación es la de §4.
- ADR-0024 §10, «El registro», suma las repeticiones de una confirmación (§4).
- ADR-0025 §3 sigue para las búsquedas; la familia de una finalista confirmada es la de §5, que da la ruta de la familia con el identificador de la confirmación. ADR-0025 §5 suma las comprobaciones de §6, y §11, lo que dice su informe (§6).
- ADR-0023 §7 suma a `permanente/` la medición de §7.
- ADR-0027 §1, punto 2, suma la fase de la confirmación (§8).
- ADR-0023 §5 y ADR-0019 §6 suman, desde el PR 1a, la ruta de lectura de los datasets de la medición (§7, «Los datos»).

## Consecuencias

- Una búsqueda del oro en velas puede terminar en una versión en `shadow`, con la misma prueba fuera de muestra que una en ticks.
- Lo que se congela se midió en las velas que verá `shadow`, no en las de Deriv.
- El Sharpe deflactado de una finalista confirmada cuenta las mediciones de las dos familias, así que su umbral nunca es más bajo que con una sola.
- Las búsquedas del oro en velas tardan más en el VPS del motor, y la agenda espera a sus confirmaciones.
- La API guarda dos objetos nuevos append-only, con su auditoría.

## Alternativas descartadas

- **Capturar en vivo las velas de Deriv del oro** y llevar `shadow` a esas velas. Pide una secuencia en vivo nueva, otra entrada del motor `shadow` y cambiar el plan §4.1 y ADR-0026. El propietario eligió la confirmación el 2026-12-30, y queda como la opción si la medición (§7) sale mal.
- **Congelar en velas de Deriv y hacer la prueba fuera de muestra con las velas de los lotes.** La evidencia no sería de lo que corre `shadow` (plan §4.1).
- **Confirmar solo las que pasan en velas de Deriv.** Pide pasar dos veces sobre los mismos días y deja una parte de la decisión en velas que `shadow` no ve. El propietario pidió que se congele lo que pasa en las de buoh (Contexto).
- **Contar solo la familia de ticks**, como dice ADR-0025 §3. No contaría las pruebas de la búsqueda en velas sobre los mismos días.
- **Una búsqueda en ticks que parte de las finalistas en velas.** Elegiría otra vez en ticks, con otras pruebas, y ya no sería una confirmación.
- **Medir también la validación en el PR 1.** Miraría la validación en ticks antes de registrar la confirmación.
- **Medir desde el sandbox o en el VPS de producción.** El agente lee la producción desde el VPS de producción (ADR-0028 §8), donde la lectura de un año de ticks compite con la captura, y el VPS del motor ya lee esos datos por partes.

## Condiciones de revisión

- Si la medición (§7) da menos de la mitad de las entradas con pareja, el propietario decide antes del PR 3.
- Si la medición en ticks de una confirmación llega a su tope de 12 horas, o un encargo de su repetición termina con `timeout`, se revisa §4 con lo medido.
- Si en las primeras confirmaciones no pasa la muestra mínima casi ninguna finalista que la pasaba en velas de Deriv, se revisa con el propietario si seguir buscando en velas.
- Si Deriv cambia cómo arma sus velas, se repite la medición.

## Referencias verificadas

- Las decisiones del propietario: [decisiones vigentes](../../gobierno/decisiones-vigentes.md), «La búsqueda y la agenda del motor», «La repetición y `preparar.sh` durante una repetición» y «Las búsquedas en velas hasta `shadow`». Los tiempos de la repetición en una búsqueda en ticks de 187 días: la descripción del PR de la repetición (#309).
- La agenda, la repetición y los dos `internal`: ADR-0023 §14, precisiones del PR de la búsqueda y la agenda y del PR de la repetición. La historia de ticks y de velas: [evidencia de F2.5b](../../operacion/evidencia-mercados-f2-5b.md), «Lo descargado: la historia».
- El código citado, en `main` el 2026-12-31, después del PR #310: `filters_apply`, `_eligible` y `can_freeze` en `research/python/buoh_research/freeze.py`; `_location` en `research/python/buoh_research/service.py`; `freezeRejection` en `apps/api/src/research/freezes.ts` y `checkResearchBacktest` en `apps/api/src/research/backtests.ts`; el refinamiento de `researchCandidateFreezeSchema` en `packages/contracts/src/evaluation.ts`, que solo admite ticks de un mercado en vivo; y `STRATEGY_TIMEFRAMES` y `STRATEGY_CANDLE_TIMEFRAMES` en `packages/contracts/src/strategy-definition.ts`.
