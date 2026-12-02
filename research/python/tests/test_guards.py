"""Las guardas de `conftest.py` cierran la red, el reloj real y el azar sin semilla."""

import ast
import datetime
import os
import random
import secrets
import socket
import time
import uuid
from collections.abc import Callable
from pathlib import Path

import numpy as np
import pytest

# Cada llamada busca la función al ejecutarse, después de las guardas.
FORBIDDEN: list[Callable[[], object]] = [
    lambda: socket.create_connection(("127.0.0.1", 9)),
    lambda: socket.getaddrinfo("example.com", 443),
    lambda: socket.socket().connect(("127.0.0.1", 9)),
    lambda: time.time(),
    lambda: time.time_ns(),
    lambda: time.localtime(),
    lambda: time.clock_gettime(time.CLOCK_REALTIME),
    lambda: datetime.datetime.now(),
    lambda: datetime.datetime.now(datetime.UTC),
    lambda: datetime.datetime.utcnow(),
    lambda: datetime.date.today(),
    lambda: random.random(),
    lambda: random.gauss(0.0, 1.0),
    lambda: random.shuffle([1, 2]),
    lambda: random.Random(),
    lambda: random.SystemRandom(),
    lambda: secrets.token_hex(4),
    lambda: secrets.SystemRandom(),
    lambda: socket.gethostbyname_ex("example.com"),
    lambda: os.urandom(4),
    lambda: uuid.uuid1(),
    lambda: uuid.uuid4(),
    lambda: uuid.uuid7(),
    lambda: np.random.random(),
    lambda: np.random.normal(),
    lambda: np.random.mtrand.normal(),
    lambda: np.random.permutation(3),
    lambda: np.random.default_rng(),
    lambda: np.random.RandomState().random(),
    lambda: np.random.RandomState().randint(0, 3),
    lambda: np.random.RandomState().seed(),
    lambda: np.random.PCG64(),
    lambda: np.random.SeedSequence(),
    lambda: np.random.mtrand.RandomState().normal(),
    lambda: np.random.bit_generator.SeedSequence(),
]


@pytest.mark.parametrize("call", FORBIDDEN)
def test_lo_prohibido_falla(call: Callable[[], object]) -> None:
    with pytest.raises(AssertionError, match="no está permitido"):
        call()


def test_el_azar_con_semilla_se_repite() -> None:
    first = np.random.default_rng(20261201).integers(0, 1000, size=5)
    second = np.random.Generator(np.random.PCG64(20261201)).integers(0, 1000, size=5)
    assert first.tolist() == second.tolist()
    assert random.Random(7).random() == random.Random(7).random()
    # Como `LazyRandomState` de Optuna: vacío y sembrado antes de usarlo.
    state = np.random.RandomState()
    state.seed(7)
    assert state.random() == np.random.RandomState(7).random()


def test_fechas_fijas_siguen_valiendo() -> None:
    instant = datetime.datetime.fromisoformat("2026-01-05T00:00:00.000+00:00")
    assert instant.year == 2026


GUARDED_MODULES = {"datetime", "os", "random", "secrets", "socket", "time", "uuid"}


def test_el_motor_importa_los_modulos_guardados_y_no_sus_nombres() -> None:
    # Un `from time import time` tomaría la función antes de la guarda y la saltaría.
    package = Path(__file__).resolve().parents[1] / "buoh_research"
    for source in sorted(package.rglob("*.py")):
        for node in ast.walk(ast.parse(source.read_text(encoding="utf-8"))):
            if isinstance(node, ast.ImportFrom) and node.level == 0 and node.module is not None:
                root = node.module.split(".")[0]
                assert root not in GUARDED_MODULES, f"{source.name}: from {node.module} import"
                assert not node.module.startswith("numpy.random"), f"{source.name}: {node.module}"
