"""Los datasets de los lotes desde la caché de los objetos (ADR-0023 §3 y §4; ADR-0024 §4 y §8;
PR 5b de ADR-0023 §14).

La historia de ticks y de velas, las velas de `lotes_velas`, los horarios, los contratos y las
cotizaciones no pasan por la vista (ADR-0024 §2): el motor los lee de los objetos verificados de
`buoh_research.datasets.ObjectCache`, como `readParts` y `readDocument` de
`apps/backtest/src/parts.ts`, y los pasa a entradas del anfitrión como
`apps/backtest/src/inputs.ts`.

Cada parte se comprueba entera antes de dar sus registros: su tamaño y el SHA-256 de su objeto, que
ya comprobó `fetch_datasets` pero se vuelve a mirar porque la caché se puede tocar entre medias; su
gzip, si lo tiene, con 64 MiB al descomprimirla; cada línea, de 64 KiB como mucho, en JCS y con el
JSON Schema de su contrato; y, al final, su hash lógico y su número de registros, los de su
artefacto en el manifiesto. El JSON Schema fija la forma; las reglas entre campos de sus contratos
las cumplió la publicación, que las comprobó al escribirlas.

Un objeto que ya no está en la caché es `object_missing`, y uno que no es el de su SHA-256,
`object_hash_mismatch`; lo demás que no pasa es `record_invalid`. Con cualquiera, el dataset queda
fuera, con ese código (`RESEARCH_DATASET_EXCLUSIONS`), como en `buoh_research.datasets`.
"""

import functools
import hashlib
import json
import zlib
from collections.abc import Iterator, Mapping
from typing import Any, Final, Literal

from buoh_research import evaluator as ev
from buoh_research import host as hs
from buoh_research.contracts import ContractValidator, canonical_json, load_validator
from buoh_research.datasets import (
    MANIFEST_MAX_BYTES,
    OBJECT_MAX_BYTES,
    DatasetRef,
    ExclusionCode,
    ObjectCache,
)
from buoh_research.storage import ObjectReadError
from buoh_research.view import instant_ms

#: Lo que ocupa una parte al descomprimirla, como mucho (`PART_MAX_LOGICAL_BYTES`).
LOGICAL_MAX_BYTES: Final = 64 * 1024 * 1024
#: Una línea de una parte, como mucho (`PART_MAX_LINE_BYTES`).
LINE_MAX_BYTES: Final = 64 * 1024
#: El core de un dataset de los lotes.
BATCH_CORE_VERSION: Final = "1.1.0"

BatchRole = Literal[
    "contract_offers",
    "contract_quotes",
    "market_candles",
    "normalized_ticks",
    "quality_incidents",
    "trading_sessions",
]

#: El contrato de los registros de cada rol (`ROLE_SCHEMAS` de `apps/backtest`).
_ROLE_SCHEMAS: Final[Mapping[str, str]] = {
    "contract_offers": "contract-offer",
    "contract_quotes": "contract-quote",
    "market_candles": "market-candle",
    "normalized_ticks": "market-tick",
    "quality_incidents": "data-quality-incident",
    "trading_sessions": "trading-session",
}
_DOCUMENT_ROLES: Final = frozenset({"quality_profile", "source_schema"})


class BatchDatasetError(ValueError):
    """Un dataset de los lotes que no se puede leer: queda fuera, con su código."""

    def __init__(self, code: ExclusionCode) -> None:
        super().__init__(code)
        self.code: Final = code


@functools.cache
def _validator(role: str) -> ContractValidator:
    return load_validator(_ROLE_SCHEMAS[role])


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def read_manifest(objects: ObjectCache, ref: DatasetRef) -> dict[str, Any]:
    """El manifiesto de `ref` de la caché, que `fetch_datasets` dejó verificado: con el SHA-256 de
    la API, en JCS y del dataset."""
    try:
        data = objects.get(ref.manifest_key, MANIFEST_MAX_BYTES)
    except ObjectReadError:
        raise BatchDatasetError("object_missing") from None
    if _sha256(data) != ref.manifest_object_bytes_sha256:
        raise BatchDatasetError("manifest_hash_mismatch")
    try:
        document = json.loads(data.decode("utf-8", errors="strict"))
    except UnicodeDecodeError, ValueError:
        raise BatchDatasetError("record_invalid") from None
    if not isinstance(document, dict) or document.get("dataset_id") != ref.dataset_id:
        raise BatchDatasetError("record_invalid")
    return document


def is_batch(manifest: Mapping[str, Any]) -> bool:
    """Si el manifiesto es de un dataset de los lotes."""
    return bool(manifest["manifest_core"]["schema_version"] == BATCH_CORE_VERSION)


def profile_of(manifest: Mapping[str, Any]) -> ev.EvaluatorProfile:
    core = manifest["manifest_core"]
    return ev.EvaluatorProfile(id=core["quality_profile_id"], sha256=core["quality_profile_sha256"])


def has_records(manifest: Mapping[str, Any], role: BatchRole) -> bool:
    """Si el rol tiene algún registro: los vacíos no se leen, como en `apps/backtest`."""
    return any(
        artifact["role"] == role and artifact["record_count"] > 0
        for artifact in manifest["manifest_core"]["logical_artifacts"]
    )


def _object_key(entry: Mapping[str, Any]) -> str:
    """La clave del objeto: la ruta de su URI, que termina en `sha256/<su SHA-256>`."""
    uri = entry["uri"]
    if not isinstance(uri, str) or not uri.startswith("s3://"):
        raise BatchDatasetError("record_invalid")
    bucket, _, key = uri.removeprefix("s3://").partition("/")
    segments = key.split("/")
    if (
        not bucket
        or any(segment in ("", ".", "..") for segment in segments)
        or len(segments) < 2
        or segments[-2] != "sha256"
        or segments[-1] != entry["object_bytes_sha256"]
    ):
        raise BatchDatasetError("record_invalid")
    return key


def is_object_key(entry: Mapping[str, Any]) -> bool:
    """Si la URI del objeto es la de su SHA-256."""
    try:
        _object_key(entry)
    except BatchDatasetError:
        return False
    return True


def _physical(objects: ObjectCache, entry: Mapping[str, Any]) -> bytes:
    """Los bytes del objeto de la caché, con su tamaño y su SHA-256."""
    size = entry["size_bytes"]
    if not isinstance(size, int) or size > OBJECT_MAX_BYTES:
        raise BatchDatasetError("record_invalid")
    try:
        data = objects.get(_object_key(entry), size)
    except ObjectReadError as error:
        raise BatchDatasetError(
            "object_missing" if error.reason == "not_found" else "object_hash_mismatch"
        ) from None
    if len(data) != size or _sha256(data) != entry["object_bytes_sha256"]:
        raise BatchDatasetError("object_hash_mismatch")
    return data


def _logical(data: bytes, compression: object) -> bytes:
    """Los bytes lógicos: los mismos sin comprimir, o los del gzip, con uno o más miembros, hasta
    64 MiB."""
    if compression == "none":
        if len(data) > LOGICAL_MAX_BYTES:
            raise BatchDatasetError("record_invalid")
        return data
    if compression != "gzip":
        raise BatchDatasetError("record_invalid")
    out: list[bytes] = []
    total = 0
    rest = data
    try:
        while True:
            decompressor = zlib.decompressobj(wbits=31)
            chunk = decompressor.decompress(rest, LOGICAL_MAX_BYTES - total + 1)
            total += len(chunk)
            if total > LOGICAL_MAX_BYTES or decompressor.unconsumed_tail or not decompressor.eof:
                raise BatchDatasetError("record_invalid")
            out.append(chunk)
            rest = decompressor.unused_data
            if not rest:
                return b"".join(out)
    except zlib.error:
        raise BatchDatasetError("record_invalid") from None


def _lines(logical: bytes) -> list[bytes]:
    """Cada línea, sin su salto: el texto termina con uno, o está vacío."""
    if not logical:
        return []
    if not logical.endswith(b"\n"):
        raise BatchDatasetError("record_invalid")
    return logical[:-1].split(b"\n")


def _record(line: bytes, validator: ContractValidator) -> dict[str, Any]:
    if len(line) > LINE_MAX_BYTES:
        raise BatchDatasetError("record_invalid")
    try:
        value = json.loads(line.decode("utf-8", errors="strict"))
        canonical = canonical_json(value)
    except UnicodeDecodeError, ValueError, TypeError, OverflowError:
        raise BatchDatasetError("record_invalid") from None
    if canonical != line or not isinstance(value, dict) or not validator.is_valid(value):
        raise BatchDatasetError("record_invalid")
    return value


def role_parts(
    objects: ObjectCache, manifest: Mapping[str, Any], role: BatchRole
) -> Iterator[tuple[str, str, tuple[dict[str, Any], ...]]]:
    """Las partes de un rol del dataset, en el orden de sus artefactos, cada una verificada entera
    antes de salir: los SHA-256 de su objeto y de su contenido lógico, y sus registros."""
    if not is_batch(manifest):
        raise ValueError("El motor lee de la captura solo su vista.")
    entries = {entry["artifact_id"]: entry for entry in manifest["storage_objects"]}
    validator = _validator(role)
    for artifact in manifest["manifest_core"]["logical_artifacts"]:
        if artifact["role"] != role:
            continue
        entry = entries.get(artifact["artifact_id"])
        if entry is None or entry["role"] != role:
            raise BatchDatasetError("record_invalid")
        logical = _logical(_physical(objects, entry), entry["compression"])
        digest = _sha256(logical)
        lines = _lines(logical)
        if (
            len(lines) != artifact["record_count"]
            or digest != artifact["logical_content_sha256"]
            or digest != entry["logical_content_sha256"]
        ):
            raise BatchDatasetError("record_invalid")
        records = tuple(_record(line, validator) for line in lines)
        yield entry["object_bytes_sha256"], digest, records


def role_records(
    objects: ObjectCache, manifest: Mapping[str, Any], role: BatchRole
) -> Iterator[dict[str, Any]]:
    """Los registros de un rol, de parte en parte, si tiene alguno."""
    if not has_records(manifest, role):
        return
    for _object, _logical_sha, records in role_parts(objects, manifest, role):
        yield from records


def read_document(objects: ObjectCache, manifest: Mapping[str, Any], role: str) -> Any:
    """El perfil de calidad o el esquema de fuente del dataset, verificado: el SHA-256 de su objeto
    y, como en el replay, el del JCS de su documento, que es su hash lógico."""
    if role not in _DOCUMENT_ROLES:
        raise ValueError("Solo se leen el perfil de calidad y el esquema de fuente.")
    entry = next((item for item in manifest["storage_objects"] if item["role"] == role), None)
    if entry is None:
        raise BatchDatasetError("record_invalid")
    logical = _logical(_physical(objects, entry), entry["compression"])
    try:
        document = json.loads(logical.decode("utf-8", errors="strict"))
        digest = _sha256(canonical_json(document))
    except UnicodeDecodeError, ValueError, TypeError, OverflowError:
        raise BatchDatasetError("record_invalid") from None
    if digest != entry["logical_content_sha256"]:
        raise BatchDatasetError("record_invalid")
    return document


# ---------------------------------------------------------------------------------------------
# Los registros como entradas del anfitrión (`apps/backtest/src/inputs.ts`)


def _place(sequence: str, log_number: int, observation_id: str) -> ev.ObservationRef:
    return ev.ObservationRef(
        sequence=sequence, log_number=log_number, observation_id=observation_id
    )


def tick_input(
    tick: Mapping[str, Any], sequence: str, log_number: int, profile: ev.EvaluatorProfile
) -> hs.HistoryTickInput:
    """Un `MarketTick` de la historia: su instante es su hora de la fuente."""
    return hs.HistoryTickInput(
        symbol=tick["symbol"],
        price=tick["quote_decimal"],
        source_time_ms=instant_ms(tick["event_time_utc"]),
        place=_place(sequence, log_number, tick["observation_id"]),
        profile=profile,
    )


def candle_input(
    candle: Mapping[str, Any],
    sequence: str,
    log_number: int,
    profile: ev.EvaluatorProfile,
    *,
    history: bool,
) -> hs.DerivCandleInput:
    """Una `MarketCandle` de 1 minuto: de la historia si es de `lotes_historia_velas`."""
    return hs.DerivCandleInput(
        symbol=candle["symbol"],
        history=history,
        start_ms=instant_ms(candle["open_time_utc"]),
        open=candle["open_decimal"],
        high=candle["high_decimal"],
        low=candle["low_decimal"],
        close=candle["close_decimal"],
        place=_place(sequence, log_number, candle["observation_id"]),
        profile=profile,
    )


def session_input(session: Mapping[str, Any]) -> hs.SessionInput:
    return hs.SessionInput(
        symbol=session["symbol"],
        received_at_ms=instant_ms(session["received_at_utc"]),
        date=session["trading_date"],
        intervals=tuple(
            (instant_ms(item["opens_at_utc"]), instant_ms(item["closes_at_utc"]))
            for item in session["intervals"]
        ),
    )


def offer_input(offer: Mapping[str, Any]) -> hs.OfferInput:
    return hs.OfferInput(
        symbol=offer["symbol"],
        received_at_ms=instant_ms(offer["received_at_utc"]),
        offers=tuple(offer["offers"]),
    )


def quote_input(quote: Mapping[str, Any], sequence: str, log_number: int) -> hs.QuoteInput:
    """Una `ContractQuote`: la comisión de un multiplicador o el pago de un sube/baja."""
    contract: hs.MultiplierQuoted | hs.CallPutQuoted
    if quote["contract_category"] == "multiplier":
        contract = hs.MultiplierQuoted(
            contract_type=quote["contract_type"], multiplier=quote["multiplier_decimal"]
        )
        amount = quote["commission_decimal"]
    else:
        duration = quote["duration"]
        contract = hs.CallPutQuoted(
            contract_type=quote["contract_type"],
            duration=duration["duration"],
            duration_unit=duration["duration_unit"],
        )
        amount = quote["payout_decimal"]
    return hs.QuoteInput(
        symbol=quote["symbol"],
        received_at_ms=instant_ms(quote["received_at_utc"]),
        place=_place(sequence, log_number, quote["observation_id"]),
        contract=contract,
        stake=quote["stake_decimal"],
        amount=amount,
    )


def incident_input(
    incident: Mapping[str, Any],
) -> hs.UnrecordedInput | hs.RejectionInput | None:
    """Una incidencia de los lotes que usa el anfitrión: un tramo sin ticks (`tick_gap`) o un
    rechazo de `proposal` (`contract_rejected`, por su observación); las demás, `None`."""
    evidence = incident["evidence"]
    if incident["incident_type"] == "tick_gap":
        return hs.UnrecordedInput(
            symbol=incident["symbol"],
            from_ms=instant_ms(evidence["from_event_time_utc"]),
            to_ms=instant_ms(evidence["to_event_time_utc"]),
        )
    if incident["incident_type"] == "contract_rejected":
        return hs.RejectionInput(
            symbol=incident["symbol"],
            received_at_ms=instant_ms(incident["observed_at_utc"]),
            contract_type=evidence["contract_type"],
            multiplier=evidence["multiplier_decimal"],
        )
    return None
