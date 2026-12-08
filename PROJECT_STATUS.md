---
schema_version: "1.0.0"
status_version: 179
updated_at_utc: "2026-12-08T15:20:00.000Z"
current_phase: "Fase 2 — Laboratorio y bot shadow para uso propio"
phase_status: "active"
active_work: null
next_delivery: "F2.6b"
next_requirements: ["F2-RESEARCH-001", "F2-SEARCH-001", "F2-AUDIT-001", "F2-GOV-001"]
plan: "docs/plan/fase-2-laboratorio-y-bot-shadow.md"
parallel_plans: []
---

# Estado actual de buoh

Este archivo describe únicamente el estado vigente. No es un diario: Git y los pull requests conservan el historial. Su contenido entra en vigor al fusionarse el cambio que lo modifica. Las decisiones que siguen en vigor, técnicas y del propietario, están en las [decisiones vigentes](docs/gobierno/decisiones-vigentes.md), y lo que este archivo contaba de cada entrega hasta el 2026-11-17, en el [historial de entregas](docs/plan/historial-de-entregas.md).

## Objetivo actual

Transformar una hipótesis en una estrategia viva, explicable y no ejecutora, para uso propio ([roadmap](docs/producto/roadmap.md), Fase 2). La fase termina cuando una estrategia *shadow* puede reproducir cada decisión desde datos y versiones fijados y detenerse sola ante una degradación de los datos. Su alcance, su aceptación y su secuencia, de F2.1 a F2.11, con F2.5b y F2.6b, están en el [plan de Fase 2](docs/plan/fase-2-laboratorio-y-bot-shadow.md).

## Situación

- La Fase 1 terminó el 2026-10-29 y cumplió su puerta de salida ([evidencia de la puerta de salida](docs/operacion/evidencia-puerta-fase-1.md)). Ese día el propietario decidió hacer antes la Fase 2 que la Fase 1B, la de los datos de MetaTrader 5 ([decisiones vigentes](docs/gobierno/decisiones-vigentes.md), «Orden de fases»).
- El [plan de Fase 2](docs/plan/fase-2-laboratorio-y-bot-shadow.md) fija sus requisitos `F2-*`, el corte de implementación, las ADR, la secuencia y el presupuesto. El 2026-11-16 el propietario cambió su alcance: las estrategias las busca un motor de investigación en Python y en un VPS propio, y él autoriza las que pasan al bot; entran el oro en vivo y siete mercados reales en velas (F2.5b) y el motor (F2.6b) (plan §1 y §12; decisiones vigentes, «Motor de investigación»).
- Producción corre desde el 2026-11-01 en la región `virginia` de Render, con los objetos en Cloudflare R2 ([ADR-0018](docs/arquitectura/adr/0018-sistema-de-datos-en-produccion.md)): `buoh-ingesta` captura R_100 y, desde el PR 3 de [ADR-0021](docs/arquitectura/adr/0021-mercados-reales-y-fuentes-de-investigacion.md), el oro; `buoh-operaciones` corre cada 5 minutos; y `buoh-postgres` tiene 5 GB de disco. Desde el 2026-11-03, `buoh-api` sirve la API y la web en `https://buoh-api.onrender.com` ([ADR-0019](docs/arquitectura/adr/0019-api-cuentas-y-auditoria.md)). Cuesta unos 26 USD al mes más lo que suma el oro (ADR-0018 §14, ADR-0019 §10 y ADR-0021 §6), y el total aprobado para la Fase 2 es de unos 59,60 USD al mes (decisiones vigentes, «Servidor del motor de señales *shadow*», «Lecturas de R2 del motor *shadow*» y «Lecturas de R2 por encima de lo estimado»), más unos 0,003 USD por cada hora con el gráfico del oro a la vista («Lecturas de R2 del gráfico del oro»).
- El sitio oficial está en internet desde el 2026-10-27, como sitio estático gratuito de Render, en `https://buoh-sitio.onrender.com` y sin indexar ni anunciar ([ADR-0013](docs/arquitectura/adr/0013-publicacion-del-sitio-en-render.md)).
- No existe estrategia, señal, conexión de cuenta ni ejecución `demo` o `real`. MetaTrader 5 (Deriv MT5 y Vantage) queda decidido como segunda integración ([ADR-0007](docs/arquitectura/adr/0007-varias-fuentes-y-metatrader-5.md)), sin código.
- La línea visual V1 terminó el 2026-10-25: la guía de marca, `packages/design-system`, los prototipos web, móvil y de escritorio y el sitio oficial ([ADR-0008](docs/arquitectura/adr/0008-linea-visual-marca-y-clientes-web.md) a [ADR-0011](docs/arquitectura/adr/0011-identidad-desde-el-logo-del-propietario.md)).
- La fundación de producto, arquitectura, seguridad y operación está aprobada.

### Entregas de la Fase 2

| Entrega | Estado | Evidencia |
|---|---|---|
| F2.1 Punto de control | Hecha | «Evidencia de F2.1» del [historial de entregas](docs/plan/historial-de-entregas.md) y [evidencia de memoria de F2.1](docs/operacion/evidencia-memoria-f2-1.md) |
| F2.2 Sistema de datos en producción | Hecha, con el PR 9 de ADR-0018 | [Evidencia de producción de F2.2](docs/operacion/evidencia-produccion-f2-2.md) |
| F2.3 API, cuentas y auditoría | Hecha, con el PR 7c de ADR-0019 | [Evidencia de F2.3](docs/operacion/evidencia-api-f2-3.md) |
| F2.4 Datos reales en pantalla | Hecha, con el 7b | [Evidencia de F2.4](docs/operacion/evidencia-datos-f2-4.md) |
| F2.5 Datasets vivos | Hecha, con el PR 6 de ADR-0020 | [Evidencia de los datasets vivos](docs/operacion/evidencia-datasets-f2-5.md) |
| F2.5b Mercados reales | Hecha, con el PR 8 de [ADR-0021](docs/arquitectura/adr/0021-mercados-reales-y-fuentes-de-investigacion.md): el oro en vivo, los lotes y la historia de un año, publicados. Quedan tres comprobaciones («Siguiente tarea autorizada») | [Evidencia de F2.5b](docs/operacion/evidencia-mercados-f2-5b.md) |
| F2.6 Estrategias | Hecha, con el PR 3c2 de [ADR-0022](docs/arquitectura/adr/0022-modelo-de-estrategia.md): `StrategyDefinition` 1.0.0 en `packages/contracts`, la biblioteca de indicadores, los importes, la posición y el evaluador, sobre ticks y sobre velas de Deriv, en `packages/strategy-sdk`, el registro de estrategias en la API, vacío hasta F2.8, y la sección Laboratorio en la web (ADR-0022 §13) | [Contratos de dominio](docs/arquitectura/contratos-de-dominio.md#strategydefinition) |
| F2.7 Backtest | En curso: hechos el PR 2 de [ADR-0024](docs/arquitectura/adr/0024-semantica-del-backtest.md), la vista de cada instante en `packages/domain`; el 3, sus contratos en `packages/contracts`; el 4a, el anfitrión en `packages/strategy-sdk`; el 4b, `apps/backtest` con la lectura por partes, las comprobaciones de la serie y la vista de cada dataset para el motor; el 4c, el backtest, con sus métricas, su resultado y la ruta de la réplica; el 5a, el registro de la repetición de una finalista en la API (`POST /api/v1/investigacion/backtests`); el 5b, el encargo de la repetición en `apps/backtest`; el 5c, las decisiones de cada finalista en Python, con su hash lógico; el 5d, la repetición de las finalistas en el motor, con sus variantes, la paridad, la subida a `permanente/` y el registro; el 6a, las rutas de sesión de las repeticiones en la sección Laboratorio de la API, con su `BacktestSpec` y su resultado de `permanente/`; y el 6b, la sección Laboratorio de la web con cada repetición y su bloque de contexto. Sigue el PR 7 (ADR-0024 §12) | [Contratos de dominio](docs/arquitectura/contratos-de-dominio.md#backtest) |
| F2.6b Motor de investigación | En curso: hechos los PR 2a a 2c de [ADR-0023](docs/arquitectura/adr/0023-motor-de-investigacion.md), la base de `research/python` con los indicadores en Numba, los importes y la posición, y el evaluador, los PR 3a a 3c, sus contratos en `packages/contracts` y la API del motor, con el resumen de cada búsqueda, el 4a, el bucle compilado del evaluador, el 4b, el anfitrión en Python, con la lectura de la vista de cada instante, el 4c, la búsqueda, con sus controles, sus listas, sus estadísticos y la PBO, el 4d1, la serie leída de la caché, con la memoria acotada (§11), el 4d2, la lectura de los datasets con sus hashes, el cliente de la API y la escritura de las listas, el 4d3a, una búsqueda de principio a fin, con sus tres credenciales, sus puntos de control, su tope de 48 horas y su resumen, el 4d3b, el ciclo: la agenda, el estudio, el estado y el informe semanal, el 5a, el encargo de la vista entre el motor y `apps/backtest`, el 5b, las series de cada búsqueda desde la caché, el 5c, el actualizador y la orden que arranca el servicio, el 5d1, el script y las unidades del VPS en `infra/vps-investigacion/`, el 5d2, el [runbook del motor](docs/operacion/runbook-motor-de-investigacion.md), con el diagnóstico y las variables de `buoh-api`, el 6a, las rutas de sesión del Laboratorio sobre el motor, con los prefijos propios del estado y de los informes, y el 6b, la sección Laboratorio de la web con el estado del motor, sus búsquedas y sus informes semanales. El VPS está comprado y preparado desde el 2026-12-05, y la primera búsqueda, la de final fijo, corrió del 2026-12-06 a su tope de 48 horas, el 2026-12-08. El PR 7 registró su evidencia: el motor prueba de 7 a 22 veces menos candidatas por hora de lo que pide ADR-0023 §11, y el propietario eligió acelerar el código. Siguen ese trabajo y otra medición en el VPS («Siguiente tarea autorizada») | [Evidencia de F2.6b](docs/operacion/evidencia-motor-f2-6b.md) |
| F2.8 a F2.10 | Sin empezar: las cinco ADR del laboratorio, de ADR-0022 a ADR-0026, están fusionadas | — |
| F2.11 Puerta de salida | Sin empezar | — |

Quedan abiertos de las entregas hechas:

- mostrar una por una las incidencias de cada dataset: Datos las cuenta por tipo y gravedad, y ninguna pantalla las lista todavía, tampoco la Auditoría ([concepto de interfaz](docs/diseno/concepto-de-interfaz.md) §14);
- la primera rotación de la credencial dueña de PostgreSQL, que el propietario aplazó el 2026-11-17 y es una precondición de la Fase 3B del roadmap (decisiones vigentes, «Rotación de la credencial dueña de PostgreSQL»);
- el conjunto de datasets de una búsqueda, que crece con las cotizaciones y los horarios y pasaría de los 10 000 en unos 3 años: otra versión tendrá que acotarlo (PR 3b de ADR-0023; contratos de dominio, «Mensajes de la API»);
- sustituir una publicación mal escrita: un dataset de `lotes_cotizaciones` o `lotes_horarios` que vuelve a fallar su verificación después de un commit que arregla su causa detiene los registros de búsquedas del motor (precisión del PR #170 de [ADR-0020](docs/arquitectura/adr/0020-datasets-vivos.md) §8; contratos de dominio, «Mensajes de la API»);
- un resumen de búsqueda con más de unas 500 finalistas, que no cabe en los 64 KiB del cuerpo de las rutas del motor aunque su contrato admite 1000 (PR 3c de ADR-0023; contratos de dominio, «Mensajes de la API»);
- la validación de `research/python`, que comprueba la forma de los contratos con su JSON Schema, sin `format` (de los contratos de hoy, solo dos campos `uri` no llevan además un `pattern`) ni las reglas entre campos, salvo las de `StrategyDefinition`, que desde el PR 4c comprueba un puerto de `semanticErrors` al generar las candidatas, las de `ResearchSearchSpec`, que la búsqueda comprueba antes de empezar, las del registro de una búsqueda de las que depende el motor, que comprueba su cliente de la API desde el PR 4d2, las del informe semanal y las del estado que puede romper el motor, que las comprueba antes de escribirlos desde el PR 4d3b, y las de `BacktestDecision`, que comprueba al escribir cada fila desde el PR 5c de ADR-0024. Las de las filas, los manifiestos y el resumen las cumple la búsqueda al escribirlos; la API comprueba las de los manifiestos y del resumen al registrarlo, y las de las filas todavía no (precisiones de los PR 2a, 4c, 4d2 y 4d3b de ADR-0023 §14);
- comprobar que los estadísticos suficientes de Python son, en millonésimas, los de TypeScript (ADR-0025 §14): hoy ningún código de TypeScript los calcula, y la comparación llega con el PR 4 de ADR-0025, cuando la API los recalcule desde las listas (PR 4c de ADR-0023);
- dos casos del evaluador que los vectores de `strategy-evaluator/v1` no separan, y que solo prueba Python (`research/python/tests/test_rules.py` y `test_evaluator.py`): una ventana de horas de la entrada que rechaza un instante, y una salud degradada con el mercado abierto que cambia de causa durante el cierre y detiene en la gracia de la reapertura. `packages/strategy-sdk/test/evaluator.test.ts` no los cubre (PR 2c de ADR-0023);
- la velocidad del bucle compilado del evaluador, que recorre cada evento con cada candidata: en local, con ticks sintéticos de uno por segundo, una candidata que opera a menudo tarda unos 22 ms por día, unos 8 s por año, lejos del criterio de ADR-0023 §11, un millón de candidatas sobre un año, con sus dos controles, en menos de 24 horas en el VPS-2. El PR 4c lo midió con la búsqueda entera, en local, con 3 días de entrenamiento sintéticos de R_100: unas 67 000 candidatas por hora con un proceso y unas 88 000 con cuatro, que no escalan porque cada proceso arma los eventos de cada grupo. Desde el PR 4d1, la búsqueda no guarda la serie ni los eventos de un grupo y, con su carpeta de trabajo, deja sus arrays en archivos: en local, con un proceso y velas de 1 minuto, su memoria anónima queda entre unos 322 y 358 MiB con 3 y con 14 días de R_100. Lo que depende de los puntos de la serie, como los indicadores, sigue creciendo con ella, y la temporalidad `tick` no se midió. Leer la serie de la caché hace la búsqueda entre un 15 y un 19 % más lenta, y los archivos ocupan 272 bytes por evento de ticks, grupo y ventana, y 304 con `tick`: de 4 a 4,5 GiB por grupo con un año de R_100 en la de validación. Con muchos grupos no caben en los 75 GB del VPS-2, y los que se borran se vuelven a armar (PR 4a, 4c y 4d1 de ADR-0023; las cifras, en sus descripciones). En producción, la primera búsqueda probó unas 5700 candidatas por hora, de 7 a 22 veces menos de lo que pide ese criterio, según el millón cuente o no los controles ([evidencia de F2.6b](docs/operacion/evidencia-motor-f2-6b.md), «La velocidad: el criterio de §11»);
- el paso de los lotes descarga los esquemas de la release en cada ejecución, y si la descarga falla no pide nada: así se perdieron cotizaciones el 2026-11-30 y el 2026-12-01 ([evidencia de F2.5b](docs/operacion/evidencia-mercados-f2-5b.md), «Lo capturado: los lotes»);
- el motor compone su búsqueda aunque haya un hueco entre la historia y la captura en vivo, y la API la rechaza (`search_rejected`, con `datasets_not_covered`), en cada vuelta de la agenda, cada hora, hasta que el hueco se cierra: `_block`, en `research/python/buoh_research/agenda.py`, no comprueba que una secuencia llegue hasta la siguiente. La entrada de final fijo tampoco lo comprueba, pero su período no toca la captura en vivo ([runbook del motor](docs/operacion/runbook-motor-de-investigacion.md), «La primera preparación»);
- la prueba «escribe la vista de sus datasets y el final del log, como la vista en memoria» (`apps/backtest/test/encargo.test.ts`), que queda cerca del límite de 5000 ms de Vitest: el 2026-12-05 falló tres veces dentro de `verify:pr`, en el sandbox, una con 5447 ms (PR #205) y dos por pasar de los 5000 ms (PR #206), y las tres veces pasó al repetir;
- la memoria de `buoh-api` con el gráfico, que ya no es la que usan ADR-0019 §12 y ADR-0024 §9: el 2026-12-05, en el sandbox, con el gráfico de 24 horas de R_100 y el código de `main`, su máximo llegó a 236,4 MiB, por encima de los 220,1 MiB de la [evidencia de memoria de F2.4](docs/operacion/evidencia-memoria-f2-4.md) con los que el hijo de la réplica tiene 180 MiB bajo los 435 MB; desde el PR del oro en Mercados, al pasar de R_100 al oro y volver, llegó a 248,3 MiB. Con el hijo en sus 180 MiB, el servicio llegaría a unos 437 y 449 MB. Hay que volver a medirla antes de que la réplica corra en `buoh-api` (F2.8), con la decisión del plan Standard ([decisiones vigentes](docs/gobierno/decisiones-vigentes.md), «Ventana máxima del gráfico»; las cifras, en la descripción del PR #207);
- los dos ganchos de React del Laboratorio, `useLoaded` y `useSelected` en `apps/web/src/components/LaboratorioReal.tsx`, sin prueba: `apps/web` prueba sin DOM (`renderToStaticMarkup`), así que ninguna prueba ejercita que la respuesta de una elección anterior no reemplace la de la última ni lo que pasa al cerrar la página (PR 6b de ADR-0023). Desde el PR 6b de ADR-0024 los usan también las repeticiones, y desde el PR de las páginas de Datos tampoco tiene prueba el cableado de las páginas en `apps/web/src/components/DatosReal.tsx`, que guarda las leídas y pide la siguiente al pulsar (sus pasos, en `datos/paginas.ts`, sí la tienen);
- los pendientes técnicos registrados de la Fase 1, en la [especificación de pendientes](docs/plan/especificacion-de-pendientes.md) (P-F1-07).

## Trabajo en paralelo autorizado

Ningún plan en paralelo (`parallel_plans`). La línea visual V1 terminó el 2026-10-25 (plan V1, §7). Sus piezas siguen en el repositorio; los directorios y dependencias nuevos necesitan un plan activo (AGENTS.md, «Desarrollo por fases»).

Cerrar V1, con su prototipo de escritorio, no autoriza la app real de Windows: la decisión 6 de ADR-0001 la deja para cuando esté validado el núcleo web y móvil, y el roadmap la sitúa en la Fase 7. La prioridad del propietario del 2026-10-26 por una app de escritorio con datos reales ([decisiones vigentes](docs/gobierno/decisiones-vigentes.md), «Prioridad del propietario») necesita antes su plan, y entonces se revisará esa decisión de ADR-0001.

## Siguiente tarea autorizada

**Próximos pasos, en orden** (desde el 2026-11-26: plan de Fase 2, §9; [decisiones vigentes](docs/gobierno/decisiones-vigentes.md), «Orden del código desde el 2026-11-26»). El detalle de cada incremento está en su ADR.

1. **Las comprobaciones que dejó el PR 8 de ADR-0021** ([evidencia de F2.5b](docs/operacion/evidencia-mercados-f2-5b.md), «Pendiente»): después del corte del 2026-12-07, que el log 4 del oro tiene la fila de su perfil; hacia el 2026-12-12, que la verificación de las historias terminó sin fallos; y, sin esa verificación, que las lecturas de clase B de R2 no pasan de lo que aceptó el propietario el 2026-12-03. Un PR de documentación las registra.
2. **El PR 7 de [ADR-0024](docs/arquitectura/adr/0024-semantica-del-backtest.md)**, la evidencia de las repeticiones en producción, con la de las 50 finalistas de la primera búsqueda. No espera a que F2.6b esté hecho ([plan de Fase 2](docs/plan/fase-2-laboratorio-y-bot-shadow.md) §9, precisión del PR 7 de ADR-0023). Registra también que existe el resumen de esa búsqueda ([evidencia de F2.6b](docs/operacion/evidencia-motor-f2-6b.md), «Pendiente»). Las demás entradas de la agenda siguen rechazadas hasta que termine la verificación de la historia de R_100 (paso 1). La entrada de final fijo sale de la agenda con otro PR antes de 90 días desde su búsqueda ([ADR-0023](docs/arquitectura/adr/0023-motor-de-investigacion.md) §14, precisión de la búsqueda con final fijo).
3. **El motor, más rápido** (evidencia de F2.6b, «Pendiente»; [decisiones vigentes](docs/gobierno/decisiones-vigentes.md), «Velocidad del motor»): un PR pequeño que guarda el `errno` de un error del motor, sin su mensaje; un PR que mide en local dónde va el tiempo de la búsqueda; uno o dos que la aceleran sin cambiar ninguna decisión; y otra medición en el VPS con el criterio de ADR-0023 §11, con la que F2.6b está hecho. La primera búsqueda del oro espera a la verificación de su historia y, en la lectura del agente, también a esa medición, porque sin acelerar no llegaría a validar en 48 horas; entonces busca con el presupuesto entero (decisiones vigentes, «Búsqueda del oro»). El PR del `errno` lo pidió el propietario el 2026-12-08 (decisiones vigentes, «El `errno` de los errores del motor»). F2.8 empieza con F2.7 y F2.6b hechos (plan de Fase 2, §9), así que hasta entonces solo están autorizados los incrementos de código de este paso y del 4.
4. **El panel del motor** en la sección Laboratorio ([ADR-0027](docs/arquitectura/adr/0027-panel-del-motor.md)): sus cuatro PR, en el orden de su §9, después de los PR 7 de ADR-0023 y de ADR-0024 y antes del primer PR de código de F2.8 ([decisiones vigentes](docs/gobierno/decisiones-vigentes.md), «Panel del motor»). Van después de los del paso 3, para que la búsqueda del oro no espere más: es la lectura del agente de las dos decisiones, y el orden lo puede cambiar el propietario.

Cada vez que lee producción, el agente mira también la memoria de `buoh-operaciones` que guarda el paso `memory`, y se la presenta al propietario cuando lo dicen las decisiones vigentes («Memoria medida de `buoh-operaciones`»).

## Bloqueos

Ninguno.

## Decisiones pendientes

- Rotar también la contraseña de `buoh_agente`, que quedó en un registro de Kiro el 2026-11-01. Con ella se leen los logs de la captura y, en las estadísticas de PostgreSQL, cuándo entra y cuándo usa la web el propietario, nunca las filas de `buoh_api` (ADR-0019 §7). El propietario decidió no rotarla el 2026-11-01 y el 2026-11-02 (runbook de ingesta, «Acceso del agente»). El 2026-11-04 el agente le recomendó rotarla junto con la credencial dueña, y el 2026-11-12 se lo volvió a preguntar. Falta su respuesta: tampoco decidió sobre ella el 2026-11-17, cuando aplazó la dueña hasta la beta externa ([decisiones vigentes](docs/gobierno/decisiones-vigentes.md), «Rotación de la credencial dueña de PostgreSQL»). Sin la dueña, se puede rotar sola, el día que él quiera, con una sesión nueva de Kiro para la contraseña nueva, y el agente lo sigue recomendando. Si va con la dueña, el agente le explica antes su orden (runbook de ingesta, «Rotar credenciales»).
- Jurisdicción inicial del producto comercial.
- Universo definitivo de índices y tipos de contrato. Para la Fase 2 está decidido desde el 2026-11-16: R_100 y el oro en vivo, siete mercados en velas, y multiplicadores y sube/baja ([decisiones vigentes](docs/gobierno/decisiones-vigentes.md), «Motor de investigación»). Las exportaciones de velas de MT5 del propietario, que todavía no existen, llegan más adelante con su propio plan.
- Equipo de la terminal MT5 (PC dedicado del propietario o servidor Windows o Linux con Wine) y su protección. Se decide en el primer incremento de Fase 1B (ADR-0007).
- Revisión de términos de Deriv MT5, Vantage y MetaQuotes, y entidad de Vantage aplicable. Se completa en el primer incremento de Fase 1B.
- Dominio propio del sitio oficial y revisión legal de su texto, antes de comprar el dominio, quitar el `noindex` o anunciarlo (ADR-0013).
- Firmar el instalador de escritorio antes de distribuirlo (ADR-0010). El propietario ya lo instaló y probó en su PC el 2026-10-25.
- Probar la app móvil en un teléfono real (Expo Go para el SDK 58 aún no está en las tiendas, o una compilación nativa), y cómo compilarla y distribuirla (ADR-0009).
- Qué cuenta como reautenticación en un teléfono para pedir el modo `real` o volver a encender una estrategia en `real` desde el móvil. Se define en la revisión de amenazas de la Fase 5 (P-V1-05 de la [especificación de pendientes](docs/plan/especificacion-de-pendientes.md)).
- Límites monetarios y política de riesgo para fases `demo` y `real`. La caída máxima del 50 % del capital de cada estrategia vale para el backtest, `shadow` y demo ([decisiones vigentes](docs/gobierno/decisiones-vigentes.md), «Motor de investigación»); el límite para dinero real se decide antes de la Fase 5. También cómo se reanuda en demo y con dinero real una estrategia detenida por datos degradados ([decisiones vigentes](docs/gobierno/decisiones-vigentes.md), «Disco, VPS y reanudación»).
- Proveedor de pagos y modelo de suscripción.

## Evidencia requerida para cambiar de fase

La Fase 2 solo puede marcarse `done` cuando cumple la Definition of Done de su [plan](docs/plan/fase-2-laboratorio-y-bot-shadow.md) (§13), que concreta el criterio de salida del roadmap («Objetivo actual»). La Fase 1 cumplió el suyo el 2026-10-29 («Evidencia de F1.5» del [historial de entregas](docs/plan/historial-de-entregas.md)).

## Mantenimiento obligatorio

Actualizar este archivo en el mismo PR cuando cambie cualquiera de estos elementos:

- fase o estado de fase;
- objetivo o tarea siguiente;
- bloqueo o decisión pendiente;
- componente autorizado para implementarse;
- evidencia de una puerta de salida.

No actualizarlo por cambios internos que no alteren el estado del proyecto. No registrar porcentajes subjetivos de avance ni afirmar verificaciones no ejecutadas.

Este archivo solo describe lo vigente:

- cada entrega, terminada o en curso, ocupa una o dos líneas de «Entregas de la Fase 2», con lo hecho y el enlace a su ADR o a su evidencia; su detalle queda en su ADR, en su evidencia y en sus PR (`CONTRIBUTING.md`, «Documentación y estado»);
- cada paso de «Siguiente tarea autorizada» dice qué falta, sin la historia de cómo se llegó;
- cada decisión del propietario, con sus palabras y su fecha, va a las [decisiones vigentes](docs/gobierno/decisiones-vigentes.md), y aquí solo su efecto en el trabajo siguiente;
- el [historial de entregas](docs/plan/historial-de-entregas.md) está congelado: no se le añade nada.

Al cambiar `plan` o `parallel_plans`, el mismo PR actualiza las partes de los planes que se leen al arrancar (`.kiro/steering/entorno-sandbox-kiro.md`, «Arranque de sesión», paso 3).
