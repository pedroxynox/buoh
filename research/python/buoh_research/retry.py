"""Cuándo reintenta el servicio (ADR-0023 §1 y §7; PR 4d3 de su §14).

Los clientes hacen un solo intento (`buoh_research.api_client` y `buoh_research.storage`), y el
servicio decide. Reintenta lo que puede pasar solo: no tener respuesta de la API ni de R2
(`api_unavailable` y `storage_unavailable`), y una respuesta de la API que pide esperar o que es
suya, con 429 o un 5xx (`rate_limited`, `limit_reached`, `not_ready`, `storage_unavailable` o
`internal`). Espera 30 s y después el doble cada vez, hasta 1 hora, como los reinicios de
`buoh-motor` (ADR-0023 §8), o lo que pida la API si es más (`Retry-After`). No se rinde: el motor
espera la respuesta de la API antes de seguir (ADR-0023 §1), y escribir otra vez en
`buoh-investigacion` no cambia nada (`If-None-Match: *`).

Lo demás no se reintenta, porque repetirlo da lo mismo: un 4xx de la API que no es 429, como una
especificación que rechaza, y un 4xx de R2 (`storage_rejected`), como un token sin permiso. Sale
tal cual, para quien llamó. Cada fallo, reintentado o no, se cuenta por su código
(`RESEARCH_ENGINE_ERRORS`) para el estado del motor.
"""

import errno
from collections.abc import Callable
from dataclasses import dataclass
from typing import Final

from buoh_research.api_client import ApiRejectedError, ApiUnavailableError
from buoh_research.storage import StorageRejectedError, StorageUnavailableError

#: La primera espera y la mayor, en segundos.
FIRST_DELAY_SECONDS: Final = 30.0
MAX_DELAY_SECONDS: Final = 3600.0


@dataclass(frozen=True, slots=True)
class Retrying:
    """Cómo espera el servicio: `sleep` espera los segundos que recibe, y `on_error` cuenta cada
    fallo por su código. Las pruebas los sustituyen."""

    sleep: Callable[[float], None]
    on_error: Callable[[str], None]


def error_code(error: BaseException) -> str | None:
    """El código de `RESEARCH_ENGINE_ERRORS` de un fallo de la API o de R2, o `None`."""
    if isinstance(error, ApiRejectedError | ApiUnavailableError | StorageUnavailableError):
        return error.code
    return None


def failure_text(error: BaseException) -> str:
    """Lo que las órdenes del motor muestran de un fallo, nunca su mensaje, que puede llevar un
    servidor o un endpoint: su clase, su código de `error_code` si lo tiene y, en un `OSError`, su
    `errno` con su nombre, como `OSError (errno 28 ENOSPC)`, o `sin errno` si no lo trae. Un
    `errno` que no es un entero, como el primer argumento de `OSError("a", "b")`, es texto del
    mensaje y no se muestra (decisión del propietario del 2026-12-08, «El `errno` de los errores
    del motor»)."""
    parts: list[str] = []
    code = error_code(error)
    if code is not None:
        parts.append(code)
    if isinstance(error, OSError):
        number = error.errno
        if isinstance(number, int):
            name = errno.errorcode.get(number)
            parts.append(f"errno {number}" + ("" if name is None else f" {name}"))
        else:
            parts.append("sin errno")
    return type(error).__name__ + ("" if not parts else f" ({', '.join(parts)})")


def is_transient(error: BaseException) -> bool:
    """Si el fallo puede pasar solo, así que vale la pena repetir la llamada."""
    if isinstance(error, StorageRejectedError):
        return False
    if isinstance(error, ApiUnavailableError | StorageUnavailableError):
        return True
    if isinstance(error, ApiRejectedError):
        return error.status == 429 or error.status >= 500
    return False


def delay_seconds(attempt: int, error: BaseException) -> float:
    """La espera antes del intento `attempt + 1`, contando desde 0."""
    delay = min(MAX_DELAY_SECONDS, FIRST_DELAY_SECONDS * (1 << min(attempt, 16)))
    if isinstance(error, ApiRejectedError) and error.retry_after_seconds is not None:
        delay = max(delay, float(error.retry_after_seconds))
    return delay


def retry[T](operation: Callable[[], T], retrying: Retrying) -> T:
    """El resultado de `operation`, repitiéndola mientras falla con un fallo pasajero."""
    attempt = 0
    while True:
        try:
            return operation()
        except Exception as error:
            code = error_code(error)
            if code is not None:
                retrying.on_error(code)
            if not is_transient(error):
                raise
            retrying.sleep(delay_seconds(attempt, error))
            attempt += 1
