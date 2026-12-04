# research/python

El motor de investigación de buoh ([ADR-0023](../../docs/arquitectura/adr/0023-motor-de-investigacion.md)). Busca estrategias de reglas y nunca opera: nada de lo que calcula es evidencia hasta que lo repite `packages/strategy-sdk`.

Hoy trae la validación con el JSON Schema de `packages/contracts`, el JCS, la biblioteca de indicadores 1.0.0 con Numba, los importes y la posición, en binario64 con Numba y en punto fijo cerca de un umbral, el evaluador, con las reglas en Numba, con los vectores de `test-vectors/` (PR 2a a 2c de ADR-0023 §14), el bucle compilado del evaluador para la búsqueda, con ese evaluador como referencia (PR 4a), y el anfitrión de ADR-0024 §3, con los vectores de `test-vectors/strategy-host/v1`, y la lectura de las partes de la vista de cada instante que escribe `apps/backtest` (PR 4b), la búsqueda, con sus candidatas, sus tres etapas, sus controles, sus listas, sus estadísticos suficientes y la PBO (PR 4c), y la caché de las series, con la búsqueda leyendo la serie de parte en parte y los arrays de cada grupo en archivos, para no tener la serie entera en memoria (PR 4d1), y los datos y la API: la lectura de los datasets de `buoh-captura` con sus hashes y la caché de sus objetos verificados, el cliente de la API y la escritura de las listas en `buoh-investigacion` (PR 4d2), y el servicio con una búsqueda de principio a fin: la configuración con las tres credenciales del motor y ninguna más, cuándo reintenta, los puntos de control, el tope de 48 horas, las partes de cada lista escritas al completarse y el resumen con sus horas (PR 4d3a), y el ciclo: la agenda de `agenda.json`, recorrida sin volver a correr una búsqueda ya resumida, el estudio de cada mercado, el registro del ciclo, el estado de cada hora y el informe semanal (PR 4d3b), y el encargo de la vista: lo que pide a `buoh-backtest`, espera y guarda en la caché de las series (PR 5a), y las series de cada búsqueda desde la caché, con la historia, las velas y los registros de los lotes leídos y comprobados en Python y la vista del 5a, como las arma `apps/backtest` (PR 5b), y el actualizador, que instala cada versión de `main` que fusionó el propietario con CI en verde, y la orden que arranca el servicio con su versión, su configuración y sus credenciales (PR 5c).

Con uv, en la versión de `required-version` de `pyproject.toml`, desde este directorio:

```text
uv sync --locked --no-build --group test
uv run --no-sync ruff format --check .
uv run --no-sync ruff check .
uv run --no-sync mypy
uv run --no-sync pytest
```

`uv run --no-sync python -m scripts.medir_bucle [días] [candidatas]` mide en local cuántas candidatas evalúa por hora el bucle con días sintéticos, y `uv run --no-sync python -m scripts.medir_busqueda [días] [candidatas al azar] [procesos] [caché]`, cuántas prueba la búsqueda entera y su memoria anónima; con `caché`, desde la caché y con los grupos en archivos.

El VPS instala solo lo de ejecución, sin construir nada: `uv sync --locked --no-build --no-dev` (ADR-0023 §2). Allí, el actualizador es `python -m buoh_research.updater revisar --raiz <carpeta>`, `probar --raiz <carpeta> --en-uso <archivo de las versiones en uso>`, que compila y prueba `apps/backtest` en la unidad `buoh-motor-compilar@<commit>`, e `instalar --raiz <carpeta> --commit <commit>`, la orden del servicio `buoh-motor`, `python -m buoh_research.start --config <archivo>`, y la del diagnóstico, `python -m buoh_research.diagnostic --config <archivo>` (ADR-0023 §9 y §14, precisiones de los PR 5c, 5d1 y 5d2). Las unidades y el script que los corren están en [`infra/vps-investigacion/`](../../infra/vps-investigacion/), y su operación, en el [runbook del motor](../../docs/operacion/runbook-motor-de-investigacion.md).
