"""Las guardas de todas las pruebas: sin red, sin reloj real y sin azar sin semilla.

Son las de TypeScript (`F1-VECTOR-001`, ADR-0023 §13), algo más amplias: cada prueba que pida la
red, la fecha o la hora del sistema, o un número al azar sin una semilla explícita, falla. Los
contadores de duración, como `time.monotonic` o `time.perf_counter`, no dan una fecha y quedan
fuera, como `performance.now` en TypeScript.

Las guardas sustituyen los atributos de cada módulo, así que no ven un nombre importado antes
(`from time import time`). Por eso el código del motor importa los módulos, no sus nombres, y
`test_guards.py` lo comprueba.
"""

import datetime
import os
import random
import secrets
import socket
import time
import uuid
from collections.abc import Callable

import numpy as np
import pytest


def _forbidden(what: str) -> Callable[..., object]:
    def call(*_args: object, **_kwargs: object) -> object:
        raise AssertionError(f"{what} no está permitido en las pruebas del motor.")

    return call


def _seeded[T](factory: Callable[..., T], what: str) -> Callable[..., T]:
    """La fábrica, solo con una semilla explícita como primer argumento."""

    def call(seed: object = None, *args: object, **kwargs: object) -> T:
        if seed is None:
            raise AssertionError(f"{what} sin semilla no está permitido en las pruebas del motor.")
        return factory(seed, *args, **kwargs)

    return call


class _GuardedDatetime(datetime.datetime):
    """`datetime` sin el reloj: `now`, `utcnow` y `today` fallan."""

    @classmethod
    def now(cls, tz: datetime.tzinfo | None = None) -> _GuardedDatetime:
        raise AssertionError("El reloj real no está permitido en las pruebas del motor.")

    @classmethod
    def utcnow(cls) -> _GuardedDatetime:
        raise AssertionError("El reloj real no está permitido en las pruebas del motor.")

    @classmethod
    def today(cls) -> _GuardedDatetime:
        raise AssertionError("El reloj real no está permitido en las pruebas del motor.")


class _GuardedDate(datetime.date):
    @classmethod
    def today(cls) -> _GuardedDate:
        raise AssertionError("El reloj real no está permitido en las pruebas del motor.")


# Los generadores de NumPy que, sin semilla, la toman del sistema. `RandomState` va aparte, como
# subclase, porque `default_rng` lo usa en `isinstance`.
_NUMPY_SEEDED = ("default_rng", "SeedSequence", "MT19937", "PCG64", "PCG64DXSM", "Philox", "SFC64")


class _SeededRandomState(np.random.RandomState):
    def __init__(self, seed: object = None) -> None:
        if seed is None:
            raise AssertionError(
                "numpy.random.RandomState sin semilla no está permitido en las pruebas del motor."
            )
        super().__init__(seed)  # type: ignore[arg-type]


@pytest.fixture(autouse=True)
def _sin_red_reloj_ni_azar(monkeypatch: pytest.MonkeyPatch) -> None:
    # `raising=False`: algunas no existen en todos los sistemas, como `sendmsg`, `os.getrandom` o
    # `time.clock_gettime` en Windows. CI y el VPS son Linux.
    for name in ("connect", "connect_ex", "sendto", "sendmsg", "bind"):
        monkeypatch.setattr(socket.socket, name, _forbidden("La red"), raising=False)
    for name in (
        "create_connection",
        "getaddrinfo",
        "gethostbyname",
        "gethostbyname_ex",
        "gethostbyaddr",
        "getnameinfo",
        "socketpair",
    ):
        monkeypatch.setattr(socket, name, _forbidden("La red"), raising=False)

    for name in (
        "time",
        "time_ns",
        "localtime",
        "gmtime",
        "ctime",
        "asctime",
        "strftime",
        "clock_gettime",
        "clock_gettime_ns",
    ):
        monkeypatch.setattr(time, name, _forbidden("El reloj real"), raising=False)
    monkeypatch.setattr(datetime, "datetime", _GuardedDatetime)
    monkeypatch.setattr(datetime, "date", _GuardedDate)

    # Todas las funciones del generador global de `random`, y uno nuevo sin semilla.
    for name in dir(random):
        if getattr(getattr(random, name), "__self__", None) is random._inst:
            monkeypatch.setattr(random, name, _forbidden("El azar del módulo random"))
    monkeypatch.setattr(random, "Random", _seeded(random.Random, "random.Random"))
    monkeypatch.setattr(random, "SystemRandom", _forbidden("El azar del sistema"))
    monkeypatch.setattr(secrets, "SystemRandom", _forbidden("El azar del sistema"))
    for name in ("token_bytes", "token_hex", "token_urlsafe", "randbelow", "randbits", "choice"):
        monkeypatch.setattr(secrets, name, _forbidden("El azar de secrets"))
    monkeypatch.setattr(os, "urandom", _forbidden("El azar del sistema"))
    monkeypatch.setattr(os, "getrandom", _forbidden("El azar del sistema"), raising=False)
    for name in ("uuid1", "uuid4", "uuid6", "uuid7", "uuid8"):
        monkeypatch.setattr(uuid, name, _forbidden(f"El azar de {name}"))

    # Todas las funciones del generador global de NumPy, y los generadores nuevos sin semilla.
    legacy = np.random.mtrand._rand
    for module in (np.random, np.random.mtrand):
        for name in dir(module):
            if getattr(getattr(module, name), "__self__", None) is legacy:
                monkeypatch.setattr(module, name, _forbidden("El azar global de NumPy"))
    for name in _NUMPY_SEEDED:
        factory = getattr(np.random, name)
        monkeypatch.setattr(np.random, name, _seeded(factory, f"numpy.random.{name}"))
    monkeypatch.setattr(np.random, "RandomState", _SeededRandomState)
    monkeypatch.setattr(np.random.mtrand, "RandomState", _SeededRandomState)
    seed_sequence = _seeded(np.random.bit_generator.SeedSequence, "numpy SeedSequence")
    monkeypatch.setattr(np.random.bit_generator, "SeedSequence", seed_sequence)
