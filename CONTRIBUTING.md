# Contribuir a buoh

## Propósito

buoh es un sistema de investigación, señales y futura ejecución controlada. Cada cambio debe aportar evidencia verificable; no se aceptan atajos que mezclen experimentación con ejecución.

## Antes de modificar

1. Sigue el orden de lectura de [`AGENTS.md`](AGENTS.md).
2. Confirma fase, estado y siguiente tarea en [`PROJECT_STATUS.md`](PROJECT_STATUS.md).
3. Relaciona el cambio con IDs del plan activo.
4. Lee código, contratos, ADR y runbooks afectados antes de proponer cambios.
5. Si altera datos, contratos, estrategia, riesgo, ejecución, seguridad, infraestructura o alcance, actualiza la fuente canónica o crea una ADR antes del código.

Un subagente hace los pasos 1 a 4 solo con lo que pide su encargo ([AGENTS.md](AGENTS.md), «Eficiencia»).

No agregues cuentas reales, secretos, pagos ni ejecución con dinero real sin una puerta aprobada.

## Fuentes de verdad

La autoridad está asignada por materia en `AGENTS.md`; `docs/` no es una única fuente intercambiable. En particular:

- el plan activo gobierna alcance y aceptación;
- las ADR aceptadas gobiernan decisiones duraderas;
- `packages/contracts`, cuando exista, gobierna forma ejecutable de datos;
- `PROJECT_STATUS.md` gobierna el estado actual;
- README resume y enlaza, pero no decide.

Ante un conflicto, no elijas una interpretación silenciosa: aplica el protocolo de `AGENTS.md`.

## Organización autorizada para Fase 1

La Fase 1 terminó el 2026-10-29. Su [plan](docs/plan/fase-1-fundacion-de-datos.md) autorizó estas piezas, que siguen en el repositorio; los directorios y dependencias nuevos necesitan un plan activo, como el de la Fase 2 (sección siguiente):

- `apps/market-data-worker/`: adaptación de fuente y orquestación de ingesta.
- `packages/contracts/`: esquemas runtime y JSON Schema generado.
- `packages/domain/`: normalización y reglas puras de datos de mercado.
- `infra/`: PostgreSQL estándar y almacenamiento S3-compatible local.
- `test-vectors/`: oráculos sintéticos compartidos.
- `docs/`: planes, decisiones, semántica y operación.

No crees componentes futuros o directorios vacíos fuera del [corte de Fase 1](docs/plan/fase-1-fundacion-de-datos.md), del de la Fase 2 y del de la línea visual V1 (secciones siguientes).

## Organización autorizada para Fase 2

El [plan de Fase 2](docs/plan/fase-2-laboratorio-y-bot-shadow.md) (§6) autoriza estas piezas, cada una solo desde su incremento y después de su ADR:

- `apps/api/` (F2.3): API Fastify con cuentas, sesiones y laboratorio, que sirve también la web y corre la réplica de los backtests antes de `shadow`.
- `packages/strategy-sdk/` (F2.6): modelo de estrategia, indicadores y evaluador puros.
- `research/python/` (F2.6b): motor de investigación en Python acelerado, que corre en un VPS propio ([ADR-0003](docs/arquitectura/adr/0003-lenguajes-y-limites.md)).
- `apps/backtest/` (F2.7): backtests de la búsqueda con `packages/strategy-sdk`, que corren en el mismo VPS.
- `apps/signal-engine/` (F2.9): motor de señales `shadow`.

También amplía `apps/market-data-worker`, `packages/domain`, `packages/contracts`, `apps/web`, `test-vectors/` e `infra/`, este con la preparación del VPS del motor de investigación y, desde el PR 1 de [ADR-0028](docs/arquitectura/adr/0028-produccion-en-un-vps-de-ovhcloud.md) §15, la del VPS de producción, y añadió `render-datos.yaml`, el Blueprint del sistema de datos, aparte de `render.yaml`, que sigue siendo solo el sitio ([ADR-0018](docs/arquitectura/adr/0018-sistema-de-datos-en-produccion.md) §2), hasta que lo quitó el PR 6 de ADR-0028 §15, el día 8 de la mudanza. Cada directorio nuevo entra en `docs/impact-map.json` en el PR que lo crea (`F2-GOV-001`). Desde F2.1, la guardia también pide revisar los [contratos de dominio](docs/arquitectura/contratos-de-dominio.md) o ADR-0004 al tocar `packages/domain/**`. De F2.2 al PR 6 de ADR-0028 §15, que los quitó, pedía revisar la [guía de despliegue en Render](docs/operacion/despliegue-en-render.md), el [runbook de ingesta](docs/operacion/runbook-ingesta-de-datos.md) o ADR-0018 al tocar `render-datos.yaml` o su prueba. Desde F2.3, pide revisar [ADR-0019](docs/arquitectura/adr/0019-api-cuentas-y-auditoria.md) al tocar `apps/api/**`, y `pnpm run openapi:check`, dentro de `verify:core`, comprueba que `apps/api/generated/openapi.json` sigue a la tabla de rutas y a los contratos. Desde F2.6, pide revisar [ADR-0022](docs/arquitectura/adr/0022-modelo-de-estrategia.md) o, desde el PR 4a de ADR-0024, [ADR-0024](docs/arquitectura/adr/0024-semantica-del-backtest.md), la del anfitrión, al tocar `packages/strategy-sdk/**`. Desde F2.7, con el PR 4b de ADR-0024, pide revisar ADR-0024 al tocar `apps/backtest/**`. Desde F2.6b, con el PR 2a de [ADR-0023](docs/arquitectura/adr/0023-motor-de-investigacion.md), pide revisar ADR-0023 al tocar `research/python/**`. Desde F2.9, con el PR 3a de [ADR-0026](docs/arquitectura/adr/0026-motor-de-senales-shadow.md), pide revisar ADR-0026 al tocar `apps/signal-engine/**`.

## Organización autorizada para la línea visual V1

La línea visual V1 corrió en paralelo a Fase 1 y terminó el 2026-10-25. Su [plan](docs/plan/linea-visual-v1.md) y [ADR-0008](docs/arquitectura/adr/0008-linea-visual-marca-y-clientes-web.md) autorizaron estas piezas, que siguen en el repositorio; los directorios y dependencias nuevos necesitan un plan activo:

- `packages/design-system/`: tokens, CSS base y componentes React web; la guía es [`docs/diseno/marca-buoh.md`](docs/diseno/marca-buoh.md).
- `apps/web/`: prototipo navegable del producto con datos ficticios, sin API, cuentas ni brókeres.
- `apps/mobile/`: prototipo móvil (Expo) con datos ficticios ([ADR-0009](docs/arquitectura/adr/0009-prototipo-movil.md)).
- `apps/desktop/`: prototipo de escritorio (Tauri 2) que muestra `apps/web` en Windows ([ADR-0010](docs/arquitectura/adr/0010-prototipo-de-escritorio.md)). Su Rust se compila en el flujo `desktop` de CI.
- `packages/prototype-data/`: datos ficticios compartidos por los prototipos.
- `apps/site/`: sitio oficial estático, sin formularios ni recursos de terceros; sus reglas de contenido están en [`docs/diseno/sitio-oficial.md`](docs/diseno/sitio-oficial.md).
- `docs/diseno/`: marca y concepto de interfaz.

La guardia documental pide revisar la guía de marca al tocar `packages/design-system/**`, el concepto de interfaz o ADR-0008 al tocar `apps/web/**` o `packages/prototype-data/**`, el concepto de interfaz o ADR-0009 al tocar `apps/mobile/**`, el concepto de interfaz o ADR-0010 al tocar `apps/desktop/**` o su flujo de CI, y las reglas del sitio o ADR-0008 al tocar `apps/site/**`.

## Reglas de implementación

- TypeScript estricto es el lenguaje principal; Python queda fuera de la ruta inicial de ingesta.
- Valida toda entrada externa en runtime; los tipos estáticos no bastan.
- Usa UTC, UUIDv7 inyectable, esquemas versionados y SHA-256 según ADR-0004.
- Cotizaciones e importes usan representación decimal canónica, nunca punto flotante binario de dominio.
- Funciones de normalización, calidad y riesgo deben ser puras, deterministas y probadas.
- `deployment_environment`, `execution_mode`, `strategy_lifecycle` y `service_health` son ejes distintos.
- Los clientes no contienen secretos ni credenciales con capacidad directa de ejecución.
- Los datos reales de mercado y artefactos sensibles no entran en Git.

## Calidad y evidencia

El primer PR de código debe implementar la interfaz de comandos definida en el plan. Desde entonces, cada cambio ejecuta los comandos aplicables, incluyendo `pnpm run verify`.

- Las pruebas se derivan del requisito y de vectores independientes, no de la implementación terminada.
- No afirmes que algo fue verificado si no ejecutaste la comprobación.
- Un código de salida cero no demuestra por sí solo todos los criterios: registra evidencia por ID.
- Pruebas live de Deriv son opt-in y no sustituyen pruebas offline.
- No actualices snapshots o expected outputs para hacer pasar una prueba sin justificar el cambio de contrato.

Un PR que solo cambia archivos `.md` ejecuta, en lugar de `pnpm run verify`, las pruebas que leen documentos del repositorio y la guardia documental. Las dos primeras líneas van antes de cada commit. La tercera va después, cuando `git log` ya muestra el commit, porque `docs:check:pr` solo ve lo comprometido: si responde «sin cambios para evaluar», todavía no lo ve y hay que repetirla.

```text
pnpm exec turbo run test --filter=@buoh/site --filter=@buoh/mobile --filter=@buoh/desktop --filter=@buoh/design-system
pnpm run docs:check
DOCS_BASE_REF=origin/main pnpm run docs:check:pr
```

Son los paquetes cuyas pruebas leen hoy un `.md` del repositorio. El PR que añada una prueba así suma su paquete a esta lista, y si esa prueba lee un `.md` fuera de `docs/**` y de `PROJECT_STATUS.md`, lo suma también a las entradas de `test` en `turbo.json`, para que turbo no reutilice un resultado viejo. Prettier ignora los `.md`, ESLint solo revisa código, y ni el build ni las demás pruebas los leen. CI ejecuta siempre `verify:pr` entero y `test:integration`, y el PR solo está listo con CI en verde ([AGENTS.md](AGENTS.md), «Fusión»). Lo decidió el propietario el 2026-11-22 ([decisiones vigentes](docs/gobierno/decisiones-vigentes.md), «Tareas más rápidas»).

## Documentación y estado

Cada ADR nueva empieza, después de su encabezado, con una sección «Resumen para el propietario», en palabras sencillas y de unas diez líneas: qué decide, qué cuesta, qué riesgo tiene y qué aprueba quien la fusiona. Es lo que lee el propietario, que decidió el 2026-11-16 leer de cada ADR solo un resumen ([decisiones vigentes](docs/gobierno/decisiones-vigentes.md), «Orden del trabajo»); la forma la propone la dirección técnica.

Cada dato vive en su fuente canónica (`AGENTS.md`, «Autoridad por materia»). Los demás documentos la enlazan, con su sección, en lugar de repetir el dato: así un cambio toca un solo lugar, y la revisión no encuentra dos versiones del mismo dato. Al escribir o cambiar un texto, si otro documento necesita el dato, basta una frase con el enlace, sin sus cifras ni sus detalles.

Una ADR nueva fija decisiones y sus razones, y apunta a unas 4 000 palabras sin contar su resumen. Fija la secuencia de sus PR ([plan de Fase 2](docs/plan/fase-2-laboratorio-y-bot-shadow.md) §8), pero lo que no decide va a su lugar: los pasos de operación, al runbook; las cifras de cada medición, a la evidencia; y el detalle de cada PR, a su descripción. Si una ADR necesita más, su PR dice por qué.

Se escribe corto, porque cada frase de más es un sitio más donde la revisión semántica puede encontrar un dato mal escrito. El propietario decidió el 2026-11-26 lo esencial de los tres primeros puntos; lo que esta lista suma a sus palabras es propuesta de la dirección técnica, y esa decisión dice qué es ([decisiones vigentes](docs/gobierno/decisiones-vigentes.md), «Escribir más corto»):

- en `PROJECT_STATUS.md`, cada entrega ocupa una o dos líneas, con lo hecho y el enlace a su ADR o a su evidencia, y cada paso de «Siguiente tarea autorizada» dice qué falta, sin la historia de cómo se llegó;
- una ADR, y cada precisión suya, dice solo lo que decide;
- las mediciones, con sus horas y sus cifras, van en la descripción del PR o en la evidencia, y el documento que las usa da solo su conclusión, con el enlace;
- un PR no alarga un párrafo para contar lo que hizo: eso va en su descripción.

Revisa impacto documental en todo PR. Actualiza `PROJECT_STATUS.md` cuando cambien fase, objetivo, siguiente tarea, bloqueos, decisiones pendientes, componentes autorizados o evidencia de salida. No lo conviertas en un changelog. Las decisiones del propietario, con sus palabras y su fecha, van a las [decisiones vigentes](docs/gobierno/decisiones-vigentes.md).

La guardia documental de `F1-GOV-001` usa [`docs/impact-map.json`](docs/impact-map.json):

```text
pnpm run docs:check
DOCS_BASE_REF=origin/main pnpm run verify:pr
pnpm run docs:check -- --acknowledge=contracts:Razón explícita para incluir en el PR
```

GitHub Actions (`.github/workflows/verify.yml`) ejecuta `DOCS_BASE_REF=origin/main pnpm run verify:pr` en cada PR hacia `main` y en cada push a `main`, con el Node y pnpm fijados. Un segundo job ejecuta `pnpm run test:integration` contra los servicios de `infra/compose.yaml` con credenciales efímeras; localmente requiere esos servicios (ver el [runbook](docs/operacion/runbook-ingesta-de-datos.md#entorno-local-y-replay-f13)). El job `research:python` instala `research/python` con uv, primero con la orden del VPS, que falla si tiene que construir un paquete, y pasa ruff, mypy y pytest (ADR-0023 §2). El job `backtest:vps` instala `apps/backtest` como el actualizador del VPS, sin ejecutar el código de instalación de ninguna dependencia (`--ignore-scripts`), lo compila y pasa sus pruebas (ADR-0024 §9). El job `infra:vps` pasa `shellcheck` sobre los scripts de `infra/vps-investigacion/`, `systemd-analyze verify` sobre sus unidades y una prueba de que Node, con el aislamiento de `buoh-backtest`, no resuelve nombres ni abre conexiones (ADR-0023 §13); las demás pruebas de esas unidades están en `scripts/vps-investigacion.test.mjs`. Al tocar `infra/vps-investigacion/` o esa prueba, la guardia pide revisar [ADR-0023](docs/arquitectura/adr/0023-motor-de-investigacion.md) o el [runbook del motor](docs/operacion/runbook-motor-de-investigacion.md). Desde el PR 1 de ADR-0028 §15, el mismo trabajo pasa `shellcheck` sobre los scripts de `infra/vps-produccion/`, `systemd-analyze verify` sobre sus unidades y una prueba de que Caddy, en la versión que instala su script, sustituye una `CF-Connecting-IP` falsificada por la dirección de la conexión; las demás pruebas están en `scripts/vps-produccion.test.mjs`, y al tocar esa carpeta o esa prueba la guardia pide revisar [ADR-0028](docs/arquitectura/adr/0028-produccion-en-un-vps-de-ovhcloud.md) o el [runbook de producción en el VPS](docs/operacion/runbook-produccion-en-vps.md). El flujo `.github/workflows/desktop.yml` corre en Windows solo cuando cambian `apps/desktop`, `apps/web`, sus paquetes o la configuración de pnpm, Node, TypeScript o turbo: pasa `cargo fmt`, `cargo clippy` y `cargo test` y compila el instalador del prototipo de escritorio. `pnpm run data:replay` corre `scripts/data-replay.mjs`, `pnpm run data:smoke`, `scripts/data-smoke.mjs`, y `pnpm run data:health`, `scripts/data-health.mjs`; la guardia pide revisar el runbook de ingesta al tocar cualquiera de los tres. `data:smoke` es opt-in: sin `--live` no abre conexiones, así que ni `verify` ni CI tocan la red. `data:health` solo lee, y su prueba de `scripts/` solo recorre el error de uso, sin servicios. `render.yaml` define cómo Render publica el sitio oficial: al tocarlo, o su prueba `scripts/render-blueprint.test.mjs`, la guardia pide revisar [despliegue en Render](docs/operacion/despliegue-en-render.md) o [ADR-0013](docs/arquitectura/adr/0013-publicacion-del-sitio-en-render.md). `.kiro/instalar-skills.mjs` instala las skills de terceros del agente de Kiro, fuera del repositorio: al tocarlo, la guardia pide revisar el [steering de skills](.kiro/steering/skills-de-kiro.md) o [ADR-0014](docs/arquitectura/adr/0014-skills-de-terceros-para-el-agente.md).

Sin base, revisa cambios staged, unstaged y no rastreados. `verify:pr` exige `DOCS_BASE_REF` y revisa todo el rango comprometido contra la rama objetivo; lo no comprometido no cuenta. Si una ruta activa una regla, debe cambiar una fuente indicada o recibir una justificación de al menos 20 caracteres; la salida exige copiar esa razón al PR. La justificación solo se puede dar en la línea de comandos (`--acknowledge`): `verify:pr` y CI no la pasan, así que en CI toda regla activada exige cambiar una de sus fuentes, también cuando el cambio es solo de comentarios. Es lo que pide `F1-GOV-001`: el propietario decidió el 2026-10-25 que CI siga sin aceptar justificaciones. La guardia nunca modifica documentación. La seguridad y el riesgo conservan revisión humana: el propietario fusiona cada PR, y antes el agente le explica en palabras simples lo que el PR cambia en la seguridad o el riesgo, y lo que decide si crea una ADR que lo nombra entre sus decisores o cambia una decisión de una ADR así ([AGENTS.md](AGENTS.md), «Fusión»).

## Pull requests

Usa [la plantilla](.github/pull_request_template.md) y declara:

- fase e IDs atendidos;
- alcance y no-alcance;
- decisiones y supuestos;
- comandos realmente ejecutados y resultados;
- evidencia reproducible;
- impacto técnico/documental;
- riesgos, límites y siguiente relevo.

El propietario fusiona todos los PR. El agente los deja listos con las condiciones de [AGENTS.md](AGENTS.md) («Fusión») y no fusiona ninguno. No subas directamente a `main`.

## Git y commits

Usa ramas cortas con prefijo `feat/`, `fix/`, `docs/`, `chore/`, `test/` o `refactor/`. Los commits siguen:

```text
type(scope): resumen imperativo
```

Ejemplo: `feat(contracts): validate market tick schema`.

No incluyas secretos, datos de clientes, tokens de Deriv, archivos Parquet reales ni resultados no anonimizados en Git.
