"""`StrategyDefinition` 1.0.0 con su JSON Schema y su identidad (ADR-0022 §9 y §11).

Los vectores son los de `test-vectors/strategy-definition/v1`, que comprueba también TypeScript.
"""

import json
from pathlib import Path
from typing import Any

import pytest

from buoh_research.contracts import (
    SCHEMA_DIRECTORY,
    ContractValidator,
    ecmascript_pattern,
    load_validator,
    strategy_version_id,
)
from tests.vectors import REPO_ROOT, check_manifest, read_json

DIRECTORY = "strategy-definition/v1"

# Los códigos que en `packages/contracts` solo salen de la forma de la definición: del esquema
# estructural, del que se genera el JSON Schema, o, `version_unsupported`, de la comprobación de las
# versiones, que el JSON Schema fija con `const`. Los demás salen, en algún caso, de las reglas
# entre campos, que el JSON Schema no tiene (`semanticErrors` en
# `packages/contracts/src/strategy-definition.ts`).
SHAPE_ONLY_CODES = frozenset(
    {
        "execution_mode_not_allowed",
        "invalid_format",
        "invalid_type",
        "invalid_value",
        "missing_field",
        "no_conditions",
        "parameter_out_of_range",
        "too_many_conditions",
        "too_many_groups",
        "too_many_indicators",
        "unknown_field",
        "unknown_indicator",
        "version_unsupported",
    }
)

VALID: list[dict[str, Any]] = read_json(DIRECTORY, "valid.json")
INVALID: list[dict[str, Any]] = read_json(DIRECTORY, "invalid.json")


@pytest.fixture(scope="module")
def validator() -> ContractValidator:
    return load_validator("strategy-definition")


def test_los_vectores_coinciden_con_su_manifiesto() -> None:
    check_manifest(DIRECTORY, ["invalid.json", "valid.json"])


def test_el_esquema_es_el_generado_por_packages_contracts() -> None:
    location = SCHEMA_DIRECTORY.relative_to(REPO_ROOT).as_posix()
    assert location == "packages/contracts/generated/json-schema"


@pytest.mark.parametrize("vector", VALID, ids=[vector["name"] for vector in VALID])
def test_cada_definicion_valida_pasa_y_su_identidad_es_el_hash_de_su_jcs(
    validator: ContractValidator, vector: dict[str, Any]
) -> None:
    assert validator.errors(vector["definition"]) == []
    assert strategy_version_id(vector["definition"]) == vector["version_id"]


def test_la_identidad_cambia_con_cualquier_campo() -> None:
    definition = dict(VALID[0]["definition"])
    definition["description"] = definition["description"] + " "
    assert strategy_version_id(definition) != VALID[0]["version_id"]


SHAPE_INVALID = [
    vector
    for vector in INVALID
    if any(error["code"] in SHAPE_ONLY_CODES for error in vector["errors"])
]


def test_hay_vectores_de_forma_de_cada_codigo() -> None:
    codes = {error["code"] for vector in SHAPE_INVALID for error in vector["errors"]}
    assert codes >= SHAPE_ONLY_CODES


@pytest.mark.parametrize("vector", SHAPE_INVALID, ids=[vector["name"] for vector in SHAPE_INVALID])
def test_el_json_schema_rechaza_cada_error_de_forma(
    validator: ContractValidator, vector: dict[str, Any]
) -> None:
    assert validator.errors(vector["input"]) != []
    assert not validator.is_valid(vector["input"])


def test_los_patrones_se_leen_como_en_ecmascript() -> None:
    # En Python, `$` casa también antes de un salto de línea final, y `\d` con otras cifras.
    assert ecmascript_pattern(r"^[0-9]+$").search("12\n") is None
    assert ecmascript_pattern(r"^\d+$").search("1\u0662") is None
    assert ecmascript_pattern(r"^\d+$").search("12") is not None
    # Un `$` escapado o dentro de una clase sigue siendo el carácter.
    assert ecmascript_pattern(r"^a\$[$]$").search("a$$") is not None
    assert ecmascript_pattern(r"^[^\u0000-\u001F]*$").search("caf\u00e9") is not None


def test_cada_patron_de_los_contratos_se_traduce() -> None:
    patterns: set[str] = set()

    def walk(node: object) -> None:
        if isinstance(node, dict):
            if isinstance(node.get("pattern"), str):
                patterns.add(node["pattern"])
            for child in node.values():
                walk(child)
        elif isinstance(node, list):
            for child in node:
                walk(child)

    for path in sorted(SCHEMA_DIRECTORY.glob("*.schema.json")):
        walk(json.loads(path.read_text(encoding="utf-8")))
    assert len(patterns) > 20
    for pattern in patterns:
        ecmascript_pattern(pattern)


@pytest.mark.parametrize(
    "pattern", [r"^a.b$", "^[]$", "^[^]$", r"^\s$", r"^\S$", r"^\p{L}$", r"^\P{L}$", r"^(?<x>a)$"]
)
def test_lo_que_no_se_traduce_se_rechaza(pattern: str) -> None:
    with pytest.raises(ValueError, match="no se traduce"):
        ecmascript_pattern(pattern)
    # Un punto dentro de una clase, o escapado, sigue valiendo.
    assert ecmascript_pattern(r"^[a.]\.$").search("..") is not None
    assert ecmascript_pattern(r"^[a.]\.$").search(".x") is None


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("strategy_id", "busqueda-1f1f-c0\n"),
        ("semantic_version", "1.0.0\n"),
        ("semantic_version", "1.0.\u0661"),
        ("responsible", "01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e5f\n"),
    ],
)
def test_un_salto_de_linea_final_o_una_cifra_no_ascii_no_valen(
    validator: ContractValidator, field: str, value: str
) -> None:
    definition = dict(VALID[0]["definition"])
    definition[field] = value
    assert not validator.is_valid(definition)


def test_rechaza_un_nombre_de_esquema_que_no_es_de_la_lista(tmp_path: Path) -> None:
    for name in ("../strategy-definition", "Strategy", "", "a/b"):
        with pytest.raises(ValueError, match="nombre"):
            load_validator(name)
    (tmp_path / "otro.schema.json").write_text(
        '{"$schema": "http://json-schema.org/draft-07/schema#"}'
    )
    with pytest.raises(ValueError, match="2020-12"):
        load_validator("otro", tmp_path)
