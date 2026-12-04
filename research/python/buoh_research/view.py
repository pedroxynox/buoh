"""Las series del motor desde la vista de cada instante (ADR-0023 §3; ADR-0024 §2 y §9), con la
precisión del PR 4b de ADR-0023 §14.

`apps/backtest` escribe la vista de cada dataset de la captura para el motor: partes de NDJSON en
gzip, una línea en JCS por `DataViewEvent` 1.0.0, con 50 000 filas salvo la última, 16 MiB en gzip,
64 MiB al descomprimirlas y 64 KiB por línea, con el SHA-256 de su gzip, que es su nombre, y el de
su NDJSON (precisión del PR 4b de ADR-0024 §12). El final de cada log, los ticks que la vista
retenía con el instante del primer evento del log siguiente, va en sus propias partes. Aquí se
comprueba cada parte y sus eventos pasan a entradas del anfitrión (`buoh_research.host`), como
`viewInput` en `apps/backtest/src/inputs.ts`. Cómo quedan en la caché del motor está en
`buoh_research.cache` (PR 4d1 de ADR-0023 §14), y el encargo que las pide, en
`buoh_research.view_jobs` (PR 5a).

Python no vuelve a derivar la vista ni reimplementa sus reglas de calidad (ADR-0023 §3).
"""

import functools
import hashlib
import json
import re
import zlib
from collections.abc import Iterable, Iterator, Mapping
from typing import Any, Final

from buoh_research import evaluator as ev
from buoh_research.contracts import ContractValidator, canonical_json, load_validator
from buoh_research.host import HealthInput, HostInput, ViewTickInput, day_of_date

VIEW_PART_MAX_OBJECT_BYTES: Final = 16 * 1024 * 1024
VIEW_PART_MAX_LOGICAL_BYTES: Final = 64 * 1024 * 1024
VIEW_PART_MAX_LINE_BYTES: Final = 64 * 1024
VIEW_PART_MAX_ROWS: Final = 50_000

_SHA256: Final = re.compile(r"[0-9a-f]{64}", re.ASCII)
_INSTANT: Final = re.compile(
    r"([0-9]{4}-[0-9]{2}-[0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})\.([0-9]{3})Z", re.ASCII
)
_DAY_MS: Final = 86_400_000


class ViewPartError(ValueError):
    """Una parte de la vista que no es la que dice su nombre (`part_integrity_failed`)."""

    code: Final = "part_integrity_failed"


@functools.cache
def _data_view_validator() -> ContractValidator:
    return load_validator("data-view-event")


def instant_ms(text: str) -> int:
    """Los milisegundos de un instante UTC de los contratos (`AAAA-MM-DDTHH:MM:SS.mmmZ`), como
    `Date.parse` de ECMAScript."""
    match = _INSTANT.fullmatch(text) if isinstance(text, str) else None
    if match is None:
        raise ValueError("El instante no es AAAA-MM-DDTHH:MM:SS.mmmZ.")
    date, hours, minutes, seconds, millis = match.groups()
    hour, minute, second = int(hours), int(minutes), int(seconds)
    if hour > 23 or minute > 59 or second > 59:
        raise ValueError("El instante no es una hora del día.")
    value = day_of_date(date) * _DAY_MS + ((hour * 60 + minute) * 60 + second) * 1000
    return value + int(millis)


def _gunzip(data: bytes) -> bytes:
    """El contenido de un gzip, con uno o más miembros, hasta 64 MiB."""
    out: list[bytes] = []
    total = 0
    rest = data
    while True:
        decompressor = zlib.decompressobj(wbits=31)
        chunk = decompressor.decompress(rest, VIEW_PART_MAX_LOGICAL_BYTES - total + 1)
        total += len(chunk)
        if total > VIEW_PART_MAX_LOGICAL_BYTES or decompressor.unconsumed_tail:
            raise ViewPartError("La parte pasa de 64 MiB al descomprimirla.")
        if not decompressor.eof:
            raise ViewPartError("El gzip de la parte está cortado.")
        out.append(chunk)
        rest = decompressor.unused_data
        if not rest:
            return b"".join(out)


def read_view_part(
    data: bytes, *, object_sha256: str, logical_sha256: str, row_count: int
) -> tuple[dict[str, Any], ...]:
    """Los `DataViewEvent` de una parte de la vista, después de comprobarla entera.

    Comprueba el tamaño y el SHA-256 de su gzip, el de su NDJSON, sus 64 KiB por línea, que cada
    línea es el JCS de un `DataViewEvent` con su JSON Schema y el número de filas. El JSON Schema
    fija la forma; las reglas entre campos de `dataViewEventSchema`, como el orden de las marcas,
    no están en él, y las cumple la vista que escribió la parte.
    """
    if _SHA256.fullmatch(object_sha256) is None or _SHA256.fullmatch(logical_sha256) is None:
        raise ValueError("Los SHA-256 de la parte son 64 cifras hexadecimales.")
    if not isinstance(row_count, int) or not 1 <= row_count <= VIEW_PART_MAX_ROWS:
        raise ValueError("Una parte de la vista tiene de 1 a 50 000 filas.")
    if len(data) > VIEW_PART_MAX_OBJECT_BYTES:
        raise ViewPartError("La parte pasa de 16 MiB.")
    if hashlib.sha256(data).hexdigest() != object_sha256:
        raise ViewPartError("El gzip de la parte no tiene su SHA-256.")
    try:
        logical = _gunzip(data)
    except zlib.error as error:
        raise ViewPartError("La parte no es un gzip.") from error
    if hashlib.sha256(logical).hexdigest() != logical_sha256:
        raise ViewPartError("El NDJSON de la parte no tiene su SHA-256.")
    if not logical.endswith(b"\n"):
        raise ViewPartError("Cada línea de la parte termina con un salto.")
    lines = logical[:-1].split(b"\n")
    if len(lines) != row_count:
        raise ViewPartError("La parte no tiene sus filas.")
    validator = _data_view_validator()
    events: list[dict[str, Any]] = []
    for line in lines:
        if len(line) > VIEW_PART_MAX_LINE_BYTES:
            raise ViewPartError("Una línea de la parte pasa de 64 KiB.")
        try:
            value = json.loads(line.decode("utf-8"))
            canonical = canonical_json(value)
        except (UnicodeDecodeError, ValueError, TypeError, OverflowError) as error:
            raise ViewPartError("Una línea de la parte no es JSON canónico.") from error
        if canonical != line:
            raise ViewPartError("Una línea de la parte no es JSON canónico.")
        if not isinstance(value, dict) or not validator.is_valid(value):
            raise ViewPartError("Una línea de la parte no es un DataViewEvent.")
        events.append(value)
    return tuple(events)


def view_inputs(
    events: Iterable[Mapping[str, Any]],
    *,
    sequence: str,
    log_number: int,
    profile: ev.EvaluatorProfile,
) -> Iterator[HostInput]:
    """Los eventos de la vista de un dataset como entradas del anfitrión, con el lugar del dataset
    (su secuencia y su log) y el perfil de su manifiesto. Los del final de un log llevan los del
    último dataset del log, como en `apps/backtest`.

    La salud lleva la continuidad pendiente si nombra algún símbolo, y ningún fallo; un tick, su
    origen (`history_recovery` o, si no, `stream`) y `after_unrecorded` si la vista se la dio.
    """
    for event in events:
        instant = instant_ms(event["instant_utc"])
        if event["kind"] == "health":
            report = event["report"]
            yield HealthInput(
                instant_ms=instant,
                health=ev.EvaluatorHealth(
                    service_health=report["service_health"],
                    open_condition_types=tuple(report["open_condition_types"]),
                    pending_continuity=len(event["pending_continuity_symbols"]) > 0,
                    failure=None,
                ),
            )
            continue
        yield ViewTickInput(
            instant_ms=instant,
            symbol=event["symbol"],
            price=event["quote_decimal"],
            source_time_ms=instant_ms(event["event_time_utc"]),
            origin="history_recovery" if event["origin"] == "history_recovery" else "stream",
            place=ev.ObservationRef(
                sequence=sequence, log_number=log_number, observation_id=event["observation_id"]
            ),
            after_unrecorded="after_unrecorded" in event["quality_flags"],
            profile=profile,
        )
