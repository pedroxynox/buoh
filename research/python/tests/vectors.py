"""La lectura de los vectores compartidos de `test-vectors/` (ADR-0022 §11)."""

import hashlib
import json
from pathlib import Path
from typing import Any, Final

REPO_ROOT: Final = Path(__file__).resolve().parents[3]
VECTORS: Final = REPO_ROOT / "test-vectors"


def read_json(directory: str, name: str) -> Any:
    with (VECTORS / directory / name).open("rb") as file:
        return json.load(file)


def check_manifest(directory: str, paths: list[str]) -> dict[str, Any]:
    """Cada archivo del vector coincide con su manifiesto, byte a byte; devuelve el manifiesto."""
    manifest: dict[str, Any] = read_json(directory, "manifest.json")
    files = manifest["files"]
    assert [file["path"] for file in files] == paths
    for file in files:
        content = (VECTORS / directory / file["path"]).read_bytes()
        assert len(content) == file["bytes"], file["path"]
        assert hashlib.sha256(content).hexdigest() == file["sha256"], file["path"]
    return manifest
