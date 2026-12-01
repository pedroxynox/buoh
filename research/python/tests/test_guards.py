"""Las guardas de `conftest.py` cierran la red, el reloj real y el azar sin semilla."""

import datetime
import os
import random
import socket
import time
import uuid
from collections.abc import Callable

import numpy as np
import pytest


@pytest.mark.parametrize(
    "call",
    [
        lambda: socket.create_connection(("127.0.0.1", 9)),
        lambda: socket.getaddrinfo("example.com", 443),
        lambda: socket.socket().connect(("127.0.0.1", 9)),
        # Cada llamada busca la función al ejecutarse, después de las guardas.
        lambda: time.time(),
        lambda: time.time_ns(),
        lambda: datetime.datetime.now(),
        lambda: datetime.datetime.utcnow(),
        lambda: datetime.date.today(),
        lambda: random.random(),
        lambda: random.shuffle([1, 2]),
        lambda: os.urandom(4),
        lambda: uuid.uuid4(),
        lambda: np.random.random(),
        lambda: np.random.default_rng(),
    ],
)
def test_lo_prohibido_falla(call: Callable[[], object]) -> None:
    with pytest.raises(AssertionError, match="no está permitido"):
        call()


def test_el_azar_con_semilla_se_repite() -> None:
    first = np.random.default_rng(20261201).integers(0, 1000, size=5)
    second = np.random.default_rng(20261201).integers(0, 1000, size=5)
    assert first.tolist() == second.tolist()


def test_fechas_fijas_siguen_valiendo() -> None:
    instant = datetime.datetime.fromisoformat("2026-01-05T00:00:00.000+00:00")
    assert instant.year == 2026
