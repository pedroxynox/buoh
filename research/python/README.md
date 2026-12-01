# research/python

El motor de investigación de buoh ([ADR-0023](../../docs/arquitectura/adr/0023-motor-de-investigacion.md)). Busca estrategias de reglas y nunca opera: nada de lo que calcula es evidencia hasta que lo repite `packages/strategy-sdk`.

Hoy trae la validación con el JSON Schema de `packages/contracts`, el JCS y la biblioteca de indicadores 1.0.0 con Numba, con los vectores de `test-vectors/` (PR 2a de ADR-0023 §14).

Con uv, en la versión de `required-version` de `pyproject.toml`, desde este directorio:

```text
uv sync --locked --no-build --group test
uv run --no-sync ruff format --check .
uv run --no-sync ruff check .
uv run --no-sync mypy
uv run --no-sync pytest
```

El VPS instala solo lo de ejecución, sin construir nada: `uv sync --locked --no-build --no-dev` (ADR-0023 §2).
