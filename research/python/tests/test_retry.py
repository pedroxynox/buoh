"""Cuándo reintenta el servicio (PR 4d3 de ADR-0023 §14): lo pasajero, con una espera que crece
de 30 s a 1 hora o la que pide la API, sin rendirse; lo demás sale tal cual, y cada fallo se cuenta
por su código."""

import errno
from collections.abc import Callable
from typing import Any

import pytest

from buoh_research import retry as rt
from buoh_research.api_client import ApiRejectedError, ApiUnavailableError
from buoh_research.storage import StorageRejectedError, StorageUnavailableError


def _failing(errors: list[Exception], value: Any = "hecho") -> Callable[[], Any]:
    pending = list(errors)

    def operation() -> Any:
        if pending:
            raise pending.pop(0)
        return value

    return operation


def _retrying() -> tuple[rt.Retrying, list[float], list[str]]:
    sleeps: list[float] = []
    codes: list[str] = []
    return rt.Retrying(sleep=sleeps.append, on_error=codes.append), sleeps, codes


def test_reintenta_lo_pasajero_con_una_espera_que_crece_hasta_una_hora() -> None:
    retrying, sleeps, codes = _retrying()
    errors: list[Exception] = [ApiUnavailableError("network") for _ in range(9)]
    assert rt.retry(_failing(errors), retrying) == "hecho"
    assert sleeps == [30, 60, 120, 240, 480, 960, 1920, 3600, 3600]
    assert codes == ["api_unavailable"] * 9


@pytest.mark.parametrize(
    ("error", "code"),
    [
        (ApiRejectedError(429, "rate_limited", retry_after_seconds=5), "api_rejected"),
        (ApiRejectedError(429, "limit_reached"), "api_rejected"),
        (ApiRejectedError(503, "not_ready"), "api_rejected"),
        (ApiRejectedError(503, "storage_unavailable"), "api_rejected"),
        (ApiRejectedError(500, "internal"), "api_rejected"),
        (StorageUnavailableError("put"), "storage_unavailable"),
    ],
)
def test_lo_pasajero_se_reintenta(error: Exception, code: str) -> None:
    retrying, sleeps, codes = _retrying()
    assert rt.retry(_failing([error]), retrying) == "hecho"
    assert sleeps == [30]
    assert codes == [code]


def test_espera_lo_que_pide_la_api_si_es_mas() -> None:
    retrying, sleeps, _codes = _retrying()
    error = ApiRejectedError(429, "rate_limited", retry_after_seconds=45)
    assert rt.retry(_failing([error, error]), retrying) == "hecho"
    assert sleeps == [45, 60]


@pytest.mark.parametrize(
    ("error", "code"),
    [
        (ApiRejectedError(422, "search_rejected", reason="datasets_missing"), "api_rejected"),
        (ApiRejectedError(401, "unauthenticated"), "api_rejected"),
        (ApiRejectedError(404, "not_found"), "api_rejected"),
        (StorageRejectedError("put"), "storage_rejected"),
        (ValueError("un fallo del motor"), None),
    ],
)
def test_lo_demas_sale_sin_reintentar(error: Exception, code: str | None) -> None:
    retrying, sleeps, codes = _retrying()
    with pytest.raises(type(error)) as raised:
        rt.retry(_failing([error]), retrying)
    assert raised.value is error
    assert sleeps == []
    assert codes == ([] if code is None else [code])


@pytest.mark.parametrize(
    ("error", "text"),
    [
        # Como el fallo de la primera búsqueda, el 2026-12-08 a las 06:45:16 UTC, que solo dejó
        # `OSError` (evidencia de F2.6b, «El fallo del motor»).
        (
            OSError(errno.ENOSPC, "No space left on device", "/srv/https-cuenta"),
            f"OSError (errno {errno.ENOSPC} ENOSPC)",
        ),
        (OSError(errno.ENOMEM, "Cannot allocate memory"), f"OSError (errno {errno.ENOMEM} ENOMEM)"),
        (
            FileNotFoundError(errno.ENOENT, "No such file", "/srv/https-cuenta"),
            f"FileNotFoundError (errno {errno.ENOENT} ENOENT)",
        ),
        (OSError(99999, "https-cuenta"), "OSError (errno 99999)"),
        (OSError("https-cuenta"), "OSError (sin errno)"),
        # Con dos argumentos, `errno` es el primero, aunque sea texto del mensaje.
        (OSError("https-cuenta", "https-cuenta"), "OSError (sin errno)"),
        (StorageRejectedError("put"), "StorageRejectedError (storage_rejected)"),
        (ApiUnavailableError("network"), "ApiUnavailableError (api_unavailable)"),
        (RuntimeError("https-cuenta"), "RuntimeError"),
    ],
)
def test_un_fallo_se_muestra_con_su_clase_su_codigo_y_su_errno(
    error: BaseException, text: str
) -> None:
    shown = rt.failure_text(error)
    assert shown == text
    assert "cuenta" not in shown
