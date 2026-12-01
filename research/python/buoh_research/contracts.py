"""Los contratos de `packages/contracts`, por su JSON Schema 2020-12 generado.

Python valida los contratos y no inventa formatos (ADR-0003, «Contrato entre lenguajes»). El JSON
Schema fija la forma de cada contrato; las reglas entre campos de `StrategyDefinition`, como la
unidad de los dos lados de una condición o el orden canónico (ADR-0022 §9), no están en él: las
comprueba la API con `packages/contracts` al recibir lo que deja el motor (ADR-0023 §5).

La identidad de una definición es `sha256:` más el SHA-256 de su JSON canónico (JCS, RFC 8785;
ADR-0022 §9), como en TypeScript.
"""

import functools
import hashlib
import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final

import rfc8785
from jsonschema import Draft202012Validator, ValidationError, validators

# `research/python/buoh_research/contracts.py`: la raíz del repositorio está tres niveles arriba.
SCHEMA_DIRECTORY: Final = (
    Path(__file__).resolve().parents[3] / "packages" / "contracts" / "generated" / "json-schema"
)

_SCHEMA_NAME: Final = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
_UNSUPPORTED_ESCAPES: Final = frozenset({r"\s", r"\S", r"\p", r"\P"})


@functools.cache
def ecmascript_pattern(pattern: str) -> re.Pattern[str]:
    """Un `pattern` de JSON Schema, que es ECMAScript, con su significado en `re` de Python.

    En ECMAScript, `$` solo casa al final del texto, y `\\d` solo con las cifras ASCII; en Python,
    `$` casa también antes de un salto de línea final, y `\\d` con cifras de cualquier alfabeto.
    Por eso cada `$` fuera de una clase pasa a `\\Z`, y el patrón se compila con `re.ASCII`, que
    no cambia las clases escritas con `\\u`. Lo que significa otra cosa en Python, o no existe en
    él, se rechaza en lugar de validar distinto sin aviso: `.`, `[]`, `[^]`, `\\s`, `\\S`,
    `\\p{…}`, `\\P{…}` y los grupos con nombre `(?<nombre>…)`. Ningún patrón de
    `packages/contracts` los usa hoy.
    """
    translated: list[str] = []
    index = 0
    in_class = False
    while index < len(pattern):
        character = pattern[index]
        if character == "\\":
            escape = pattern[index : index + 2]
            if escape in _UNSUPPORTED_ESCAPES:
                raise ValueError(f"El patrón usa {escape}, que no se traduce a Python.")
            translated.append(escape)
            index += 2
            continue
        if in_class:
            in_class = character != "]"
        elif character == "[":
            if pattern.startswith(("[]", "[^]"), index):
                raise ValueError("El patrón usa una clase vacía, que no se traduce a Python.")
            in_class = True
        elif character == "$":
            character = r"\Z"
        elif character == ".":
            raise ValueError("El patrón usa `.`, que no se traduce a Python.")
        elif pattern.startswith("(?<", index) and not pattern.startswith(("(?<=", "(?<!"), index):
            raise ValueError("El patrón usa un grupo con nombre, que no se traduce a Python.")
        translated.append(character)
        index += 1
    return re.compile("".join(translated), re.ASCII)


def _pattern(validator: Any, pattern: str, instance: object, _schema: object) -> Any:
    if validator.is_type(instance, "string") and not ecmascript_pattern(pattern).search(
        str(instance)
    ):
        yield ValidationError(f"{instance!r} no casa con {pattern!r}")


# Draft 2020-12 con `pattern` de ECMAScript. `format` no se comprueba, como en `jsonschema` sin
# `format_checker`: `StrategyDefinition` no lo usa, y los contratos que lo usan llevan también un
# `pattern`, salvo `uri`.
_Validator: Final[Any] = validators.extend(Draft202012Validator, {"pattern": _pattern})


@dataclass(frozen=True, slots=True)
class ContractError:
    """Un error de forma: la ruta del campo y el mensaje del validador."""

    path: tuple[str | int, ...]
    message: str


class ContractValidator:
    """Valida un documento con el JSON Schema de un contrato."""

    def __init__(self, schema: dict[str, Any]) -> None:
        if schema.get("$schema") != "https://json-schema.org/draft/2020-12/schema":
            raise ValueError("El esquema no es un JSON Schema 2020-12.")
        Draft202012Validator.check_schema(schema)
        self._validator: Any = _Validator(schema)

    def errors(self, document: object) -> list[ContractError]:
        """Los errores del documento, en el orden de su ruta; una lista vacía si es válido."""
        found = [
            ContractError(path=tuple(error.absolute_path), message=str(error.message))
            for error in self._validator.iter_errors(document)
        ]
        return sorted(found, key=lambda error: (json.dumps(error.path), error.message))

    def is_valid(self, document: object) -> bool:
        return not self.errors(document)


def load_validator(name: str, directory: Path = SCHEMA_DIRECTORY) -> ContractValidator:
    """El validador de `<name>.schema.json`, como `strategy-definition`."""
    if _SCHEMA_NAME.fullmatch(name) is None:
        raise ValueError("El nombre del esquema no es válido.")
    with (directory / f"{name}.schema.json").open("rb") as file:
        schema = json.load(file)
    if not isinstance(schema, dict):
        raise ValueError("El esquema no es un objeto JSON.")
    return ContractValidator(schema)


def canonical_json(document: Any) -> bytes:
    """El JSON canónico (JCS, RFC 8785) del documento, en UTF-8."""
    return rfc8785.dumps(document)


def strategy_version_id(definition: Any) -> str:
    """El identificador de una versión de una estrategia: `sha256:` y el SHA-256 de su JCS."""
    return "sha256:" + hashlib.sha256(canonical_json(definition)).hexdigest()
