"""La escritura de las listas de candidatas en `buoh-investigacion` (ADR-0023 §6 y §7; PR 4d2 de
su §14).

Cada objeto va en `<prefijo>/<su SHA-256>`, como lo busca la API al registrar el resumen
(`researchListKey`): cada parte, por el SHA-256 de su gzip, y el manifiesto, por el de su JCS. Las
partes se escriben siempre en `temporal/`; si las listas van a `permanente/`, porque la búsqueda
tiene finalistas que se pueden congelar, se copian allí dentro de R2. El manifiesto va después de
sus partes, en el prefijo de la lista, así que un manifiesto escrito nunca nombra una parte que
falta. Escribir otra vez lo ya escrito no cambia nada (`If-None-Match: *`), así que una escritura
cortada se repite entera.

El servicio escribe las partes de cada serie cuando se completan (`write_parts`, PR 4d3), y los
manifiestos al final, con el resumen (`write_candidate_lists` con `parts_written`).
"""

import hashlib
from collections.abc import Sequence
from typing import Final, Literal

from buoh_research.contracts import canonical_json
from buoh_research.search import CandidateList
from buoh_research.storage import ObjectWriter

Location = Literal["permanente", "temporal"]
LOCATIONS: Final = ("permanente", "temporal")
#: Un manifiesto en JCS no pasa de 1 MiB (`RESEARCH_DOCUMENT_MAX_BYTES`).
MANIFEST_MAX_BYTES: Final = 1024 * 1024


def list_key(location: Location, sha256: str) -> str:
    """La clave de un objeto de una lista: `<prefijo>/<SHA-256>`, sin `sha256:`."""
    if location not in LOCATIONS:
        raise ValueError("El prefijo de una lista es permanente o temporal.")
    if len(sha256) != 64 or any(char not in "0123456789abcdef" for char in sha256):
        raise ValueError("El nombre de un objeto es su SHA-256 en hexadecimal.")
    return f"{location}/{sha256}"


def _checked(candidate_list: CandidateList) -> bytes:
    """El JCS del manifiesto, después de comprobar que su SHA-256 es su nombre y que cada parte es
    la de su manifiesto, por su tamaño y su SHA-256."""
    data = canonical_json(candidate_list.manifest)
    if len(data) > MANIFEST_MAX_BYTES or (
        hashlib.sha256(data).hexdigest() != candidate_list.manifest_sha256
    ):
        raise ValueError("El manifiesto no es el de su nombre o pasa de 1 MiB.")
    entries = candidate_list.manifest["parts"]
    if len(entries) != len(candidate_list.parts):
        raise ValueError("La lista no tiene las partes de su manifiesto.")
    for entry, part in zip(entries, candidate_list.parts, strict=True):
        if len(part) != entry["object_bytes"] or (
            hashlib.sha256(part).hexdigest() != entry["object_sha256"]
        ):
            raise ValueError("Una parte no es la de su manifiesto.")
    return data


def write_parts(bucket: ObjectWriter, candidate_list: CandidateList) -> None:
    """Escribe en `temporal/` las partes de una lista, después de comprobarla. Es lo que hace el
    servicio al completarse una serie, antes de saber dónde irá su manifiesto."""
    _checked(candidate_list)
    for entry, part in zip(candidate_list.manifest["parts"], candidate_list.parts, strict=True):
        bucket.put_if_absent(list_key("temporal", entry["object_sha256"]), part)


def write_candidate_lists(
    bucket: ObjectWriter,
    lists: Sequence[CandidateList],
    location: Location,
    *,
    parts_written: bool = False,
) -> None:
    """Escribe en `bucket` las listas de una búsqueda, todas en `location`, como pide su resumen
    (`ResearchSearchSummary`, con un mismo `location` en todas sus series). Comprueba todas antes de
    escribir la primera. Con `parts_written`, sus partes ya están en `temporal/` (`write_parts`):
    solo se copian a `permanente/`, si van allí, y se escriben los manifiestos."""
    if location not in LOCATIONS:
        raise ValueError("El prefijo de una lista es permanente o temporal.")
    manifests = [_checked(candidate_list) for candidate_list in lists]
    for candidate_list, manifest in zip(lists, manifests, strict=True):
        for entry, part in zip(candidate_list.manifest["parts"], candidate_list.parts, strict=True):
            temporal = list_key("temporal", entry["object_sha256"])
            if not parts_written:
                bucket.put_if_absent(temporal, part)
            if location == "permanente":
                bucket.copy_if_absent(temporal, list_key("permanente", entry["object_sha256"]))
        bucket.put_if_absent(list_key(location, candidate_list.manifest_sha256), manifest)
