"""Las guardas de todas las pruebas: sin red, sin reloj real y sin azar sin semilla.

Son las de TypeScript (`F1-VECTOR-001`, ADR-0023 §13): cada prueba que llame a una de estas
funciones falla. Lo que se lee del disco son los vectores y los esquemas del repositorio.
"""

import datetime
import os
import random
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


_real_default_rng = np.random.default_rng


def _seeded_rng(seed: object = None, *args: object) -> np.random.Generator:
    """`numpy.random.default_rng` solo con una semilla explícita."""
    if seed is None:
        raise AssertionError("El azar sin semilla no está permitido en las pruebas del motor.")
    return _real_default_rng(seed, *args)  # type: ignore[arg-type]


@pytest.fixture(autouse=True)
def _sin_red_reloj_ni_azar(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("connect", "connect_ex", "sendto", "bind"):
        monkeypatch.setattr(socket.socket, name, _forbidden("La red"))
    monkeypatch.setattr(socket, "create_connection", _forbidden("La red"))
    monkeypatch.setattr(socket, "getaddrinfo", _forbidden("La red"))

    for name in ("time", "time_ns", "localtime", "gmtime", "ctime", "asctime", "strftime"):
        monkeypatch.setattr(time, name, _forbidden("El reloj real"))
    monkeypatch.setattr(datetime, "datetime", _GuardedDatetime)
    monkeypatch.setattr(datetime, "date", _GuardedDate)

    for name in (
        "random",
        "randint",
        "randrange",
        "choice",
        "choices",
        "shuffle",
        "sample",
        "uniform",
        "gauss",
        "getrandbits",
        "randbytes",
        "seed",
    ):
        monkeypatch.setattr(random, name, _forbidden("El azar del módulo random"))
    monkeypatch.setattr(os, "urandom", _forbidden("El azar del sistema"))
    monkeypatch.setattr(uuid, "uuid4", _forbidden("El azar de uuid4"))
    monkeypatch.setattr(uuid, "uuid7", _forbidden("El azar de uuid7"))
    # El generador global de NumPy, sin semilla registrada, y un generador nuevo sin semilla.
    for name in ("random", "rand", "randn", "randint", "random_sample", "seed", "shuffle"):
        monkeypatch.setattr(np.random, name, _forbidden("El azar global de NumPy"))
    monkeypatch.setattr(np.random, "default_rng", _seeded_rng)
