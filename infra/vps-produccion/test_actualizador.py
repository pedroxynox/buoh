"""Pruebas del actualizador del VPS de producción (ADR-0028 §4, §10 y §11; PR 2 de su §15).

Salen de los criterios de la ADR: solo sigue `main` con commits de fusión del propietario y CI en
verde; despliega solo lo que cambió de lo que está en marcha; la captura, sin corte, y el VPS sigue
con su versión si algo falla. GitHub, git, pnpm y systemctl son falsos. Las corre
`scripts/vps-produccion.test.mjs` con `python3 -m unittest`.
"""

from __future__ import annotations

import io
import json
import os
import tarfile
import tempfile
import unittest
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import actualizador as a

a.log = lambda message: None  # type: ignore[assignment]


def sha(n: int) -> str:
    return f"{n:040x}"


class FakeGitHub:
    """`main` con su cadena de primeros padres, los archivos de cada commit, quién fusionó cada uno
    y sus comprobaciones."""

    def __init__(self) -> None:
        self.parents: dict[str, str | None] = {}
        self.files: dict[str, list[str]] = {}
        self.owner: set[str] = set()
        self.runs: dict[str, list[tuple[str, str, str | None]]] = {}
        self.main = ""
        self.calls = 0
        self.unavailable = False

    def merge(self, commit: str, files: Sequence[str], *, owner: bool = True, ci: str = "ok") -> str:
        self.parents[commit] = self.main or None
        self.files[commit] = list(files)
        if owner:
            self.owner.add(commit)
        status, conclusion = {
            "ok": ("completed", "success"),
            "pending": ("in_progress", None),
            "failed": ("completed", "failure"),
        }[ci]
        self.runs[commit] = [
            ("verify:pr", status, conclusion),
            ("test:integration", "completed", "success"),
        ]
        self.main = commit
        return commit

    def _call(self) -> None:
        self.calls += 1
        if self.unavailable:
            raise a.GitHubUnavailableError

    def head(self) -> str:
        self._call()
        return self.main

    def compare(self, base: str, head: str, page: int) -> Any:
        self._call()
        chain: list[str] = []
        current: str | None = head
        while current is not None and current != base:
            chain.append(current)
            current = self.parents.get(current)
        if current != base:
            return {"status": "diverged", "total_commits": 0, "commits": [], "files": []}
        chain.reverse()
        return {
            "status": "ahead",
            "total_commits": len(chain),
            "commits": [
                {"sha": c, "parents": [{"sha": self.parents[c]}] if self.parents[c] else []}
                for c in chain
            ],
            "files": [{"filename": f} for c in chain for f in self.files[c]],
        }

    def merged_by_owner(self, commit: str) -> bool:
        self._call()
        return commit in self.owner

    def checks(self, commit: str) -> tuple[tuple[str, str, str | None], ...]:
        self._call()
        return tuple(self.runs[commit])


class FakeSystem:
    """git, pnpm y systemctl. Una unidad arrancada desde una versión de `crashes` se reinicia sin
    parar, como un proceso que muere al arrancar."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self.commands: list[tuple[str, ...]] = []
        self.units: dict[str, tuple[str, str, str]] = {}
        self.started: dict[str, int] = {}
        self.time = 1_000_000
        self.crashes: set[str] = set()
        self.build_fails = False

    def now(self) -> float:
        """El reloj: diez segundos más en cada lectura."""
        self.time += 10
        return float(self.time)

    def start(self, unit: str) -> None:
        """Una unidad que arranca de `actual` sin el actualizador, como tras un reinicio."""
        self.units[unit] = ("active", "running", "0")
        self.started[unit] = int(self.now())

    def _version(self) -> str:
        return os.readlink(self.root / a.CURRENT).rsplit("/", 1)[-1]

    def run(self, args: Sequence[str], *, cwd: Path, timeout_s: float) -> bool:
        args = tuple(args)
        self.commands.append(args)
        if "archive" in args:
            output = next(x for x in args if x.startswith("--output=")).split("=", 1)[1]
            with tarfile.open(output, "w") as tar:
                data = b"{}"
                info = tarfile.TarInfo("package.json")
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
            return True
        if args[: len(a.BUILD_OPTIONS) + 1] == (
            *a.BUILD_OPTIONS,
            "--filter=@buoh/market-data-worker...",
        ) and args[-2:] == (
            "run",
            "build",
        ):
            return not self.build_fails
        if args[0] == "systemctl":
            verb, unit = args[1], args[2]
            if verb in ("start", "restart"):
                crashed = self._version() in self.crashes
                self.units[unit] = (
                    ("activating", "auto-restart", "1") if crashed else ("active", "running", "0")
                )
                self.started[unit] = int(self.now())
            elif verb == "stop":
                self.units[unit] = ("inactive", "dead", "0")
            return True
        return True

    def output(self, args: Sequence[str]) -> str | None:
        unit = args[-1]
        assert "--timestamp=unix" in args
        active, sub, restarts = self.units.get(unit, ("inactive", "dead", "0"))
        started = f"@{self.started[unit]}" if unit in self.started else ""
        return (
            f"ActiveState={active}\nSubState={sub}\nNRestarts={restarts}\n"
            f"ExecMainStartTimestamp={started}\n"
        )

    def systemctl(self) -> list[tuple[str, str]]:
        return [(c[1], c[2]) for c in self.commands if c[0] == "systemctl"]

    def builds(self) -> int:
        return sum(1 for c in self.commands if c[:2] == ("pnpm", "install"))


class FakeSignal:
    def __init__(self) -> None:
        self.sent: list[tuple[bool, str]] = []

    def send(self, ok: bool, message: str) -> None:
        self.sent.append((ok, message))


class UpdaterTest(unittest.TestCase):
    def setUp(self) -> None:
        self._dir = tempfile.TemporaryDirectory()
        self.root = Path(self._dir.name)
        (self.root / a.VERSIONS).mkdir()
        self.github = FakeGitHub()
        self.system = FakeSystem(self.root)
        self.signal = FakeSignal()
        self.sleeps: list[float] = []
        self.updater = a.Updater(
            self.root,
            github=self.github,  # type: ignore[arg-type]
            runner=self.system,
            signal=self.signal,
            sleep=self.sleeps.append,
            now=self.system.now,
        )

    def tearDown(self) -> None:
        self._dir.cleanup()

    def current(self) -> str:
        return os.readlink(self.root / a.CURRENT)

    def state(self) -> a.State:
        loaded = self.updater.load()
        assert loaded is not None
        return loaded

    def first(self) -> str:
        commit = self.github.merge(sha(1), ["apps/api/src/app.ts"])
        self.updater.check()
        return commit

    def test_la_primera_vuelta_arma_el_ultimo_commit_y_no_arranca_nada(self) -> None:
        commit = self.first()
        self.assertEqual(self.current(), f"versiones/{commit}")
        install = next(c for c in self.system.commands if c[:2] == ("pnpm", "install"))
        self.assertIn("--frozen-lockfile", install)
        for item in a.FILTERS:
            self.assertIn(f"--filter={item}", install)
        # La compilación, de un paquete en un paquete: con los cuatro filtros a la vez pasaba de su
        # MemoryMax (ADR-0028 §11, precisión del PR de la compilación de uno en uno).
        build = next(c for c in self.system.commands if c[-2:] == ("run", "build"))
        self.assertEqual(
            build,
            (
                "pnpm",
                "--workspace-concurrency=1",
                "--stream",
                *(f"--filter={item}" for item in a.FILTERS),
                "run",
                "build",
            ),
        )
        self.assertTrue(any(c[:3] == ("git", "-c", "protocol.allow=never") for c in self.system.commands))
        # Antes de la mudanza no hay nada en marcha: no arranca ni reinicia nada.
        self.assertEqual(self.system.systemctl(), [])
        self.assertEqual(self.signal.sent, [(True, f"installed {commit}")])
        self.assertEqual(self.state().checked, commit)

    def test_la_primera_vuelta_no_arma_un_commit_que_no_fusiono_el_propietario(self) -> None:
        self.github.merge(sha(1), ["apps/api/src/app.ts"], owner=False)
        self.updater.check()
        self.assertFalse((self.root / a.CURRENT).exists())
        self.assertEqual(self.signal.sent, [(False, f"rejected not_merged_by_owner {sha(1)}")])

    def test_un_commit_que_no_fusiono_el_propietario_lo_detiene(self) -> None:
        self.first()
        self.github.merge(sha(2), ["apps/api/src/app.ts"], owner=False)
        self.updater.check()
        self.assertEqual(self.current(), f"versiones/{sha(1)}")
        self.assertEqual(self.signal.sent[-1], (False, f"rejected not_merged_by_owner {sha(2)}"))
        # Detenido: ni pregunta a GitHub ni arma, aunque llegue otro commit bueno.
        self.github.merge(sha(3), ["apps/api/src/app.ts"])
        calls = self.github.calls
        self.updater.check()
        self.assertEqual(self.github.calls, calls)
        self.assertEqual(self.system.builds(), 1)
        self.assertEqual(self.signal.sent[-1], (False, f"rejected not_merged_by_owner {sha(2)}"))

    def test_un_main_reescrito_lo_detiene(self) -> None:
        self.first()
        self.github.main = ""
        self.github.merge(sha(9), ["apps/api/src/app.ts"])
        self.updater.check()
        self.assertEqual(
            self.signal.sent[-1], (False, f"rejected not_first_parent_descendant {sha(9)}")
        )

    def test_espera_a_ci_y_con_ci_en_rojo_se_detiene(self) -> None:
        self.first()
        self.github.merge(sha(2), ["apps/api/src/app.ts"], ci="pending")
        self.updater.check()
        self.assertEqual(self.signal.sent[-1], (True, "unchanged"))
        self.assertEqual(self.system.builds(), 1)
        self.github.runs[sha(2)][0] = ("verify:pr", "completed", "success")
        self.updater.check()
        self.assertEqual(self.current(), f"versiones/{sha(2)}")
        self.github.merge(sha(3), ["apps/api/src/app.ts"], ci="failed")
        self.updater.check()
        self.assertEqual(self.signal.sent[-1], (False, f"rejected checks_not_passed {sha(3)}"))
        self.assertEqual(self.current(), f"versiones/{sha(2)}")

    def test_falta_una_comprobacion_obligatoria_y_espera(self) -> None:
        self.first()
        self.github.merge(sha(2), ["apps/api/src/app.ts"])
        self.github.runs[sha(2)] = [("verify:pr", "completed", "success")]
        self.updater.check()
        self.assertEqual(self.signal.sent[-1], (True, "unchanged"))
        self.assertEqual(self.current(), f"versiones/{sha(1)}")

    def test_lo_que_no_corre_en_el_vps_no_arma(self) -> None:
        self.first()
        self.github.merge(
            sha(2),
            ["docs/x.md", "apps/api/README.md", "apps/api/test/a.test.ts", "research/python/x.py"],
        )
        self.updater.check()
        self.assertEqual(self.system.builds(), 1)
        self.assertEqual(self.state().checked, sha(2))
        self.assertEqual(self.signal.sent[-1], (True, "unchanged"))

    def test_la_captura_se_despliega_sin_corte(self) -> None:
        self.first()
        self.system.start("buoh-ingesta@1.service")
        self.github.merge(sha(2), ["apps/market-data-worker/src/x.ts"])
        self.updater.check()
        self.assertEqual(
            self.system.systemctl(),
            [("start", "buoh-ingesta@2.service"), ("stop", "buoh-ingesta@1.service")],
        )
        self.assertEqual(self.sleeps, [a.OBSERVE_S])
        # Y la vuelta siguiente se turna al revés.
        self.github.merge(sha(3), ["packages/domain/src/x.ts"])
        self.updater.check()
        self.assertEqual(
            self.system.systemctl()[-2:],
            [("start", "buoh-ingesta@1.service"), ("stop", "buoh-ingesta@2.service")],
        )

    def test_una_captura_nueva_que_no_arranca_se_para_y_sigue_la_vieja(self) -> None:
        self.first()
        self.system.start("buoh-ingesta@1.service")
        self.system.crashes.add(sha(2))
        self.github.merge(sha(2), ["apps/market-data-worker/src/x.ts"])
        self.updater.check()
        self.assertEqual(
            self.system.systemctl(),
            [("start", "buoh-ingesta@2.service"), ("stop", "buoh-ingesta@2.service")],
        )
        self.assertEqual(self.system.units["buoh-ingesta@1.service"][0], "active")
        self.assertEqual(self.current(), f"versiones/{sha(1)}")
        self.assertEqual(self.signal.sent[-1], (False, f"deploy_failed {sha(2)}"))
        # No lo vuelve a intentar con el mismo commit, y sigue avisando.
        self.updater.check()
        self.assertEqual(self.system.builds(), 2)
        self.assertEqual(self.signal.sent[-1], (False, f"deploy_failed {sha(2)}"))
        # Con otro commit, sí, desde la versión que ya tiene la captura.
        self.system.crashes.clear()
        self.github.merge(sha(3), ["apps/market-data-worker/src/y.ts"])
        self.updater.check()
        self.assertEqual(self.current(), f"versiones/{sha(3)}")
        self.assertEqual(self.system.units["buoh-ingesta@2.service"][0], "active")
        self.assertEqual(self.system.units["buoh-ingesta@1.service"][0], "inactive")

    def test_el_motor_de_senales_se_despliega_sin_corte(self) -> None:
        # PR 4 de ADR-0026 §13: como la captura, la otra instancia espera el bloqueo buoh:senales.
        self.first()
        self.system.start("buoh-senales@1.service")
        self.github.merge(sha(2), ["apps/signal-engine/src/x.ts"])
        self.updater.check()
        self.assertEqual(
            self.system.systemctl(),
            [("start", "buoh-senales@2.service"), ("stop", "buoh-senales@1.service")],
        )
        self.assertEqual(self.current(), f"versiones/{sha(2)}")
        # Un cambio del worker despliega primero la captura y después el motor.
        self.system.start("buoh-ingesta@1.service")
        self.github.merge(sha(3), ["apps/market-data-worker/src/x.ts"])
        self.updater.check()
        self.assertEqual(
            self.system.systemctl()[-4:],
            [
                ("start", "buoh-ingesta@2.service"),
                ("stop", "buoh-ingesta@1.service"),
                ("start", "buoh-senales@1.service"),
                ("stop", "buoh-senales@2.service"),
            ],
        )

    def test_guarda_la_version_del_motor_mientras_corre(self) -> None:
        # Como la de la captura: las fusiones que solo cambian la web no lo despliegan, y su
        # versión se queda aunque ya no sea una de las dos anteriores.
        self.first()
        self.system.start("buoh-senales@1.service")
        for n in range(2, 6):
            self.github.merge(sha(n), ["apps/web/src/x.tsx"])
            self.updater.check()
        self.assertEqual(self.system.systemctl(), [])
        kept = sorted(p.name for p in (self.root / a.VERSIONS).iterdir())
        self.assertEqual(kept, sorted([sha(1), sha(3), sha(4), sha(5)]))
        self.assertEqual(self.state().installed, (sha(1), sha(3), sha(4), sha(5)))

    def test_sin_el_motor_en_marcha_no_lo_arranca(self) -> None:
        self.first()
        self.github.merge(sha(2), ["apps/signal-engine/src/x.ts"])
        self.updater.check()
        self.assertEqual(self.system.systemctl(), [])
        self.assertEqual(self.signal.sent[-1], (True, f"installed {sha(2)}"))

    def test_un_motor_nuevo_que_no_arranca_se_para_y_sigue_el_viejo(self) -> None:
        self.first()
        self.system.start("buoh-senales@2.service")
        self.system.crashes.add(sha(2))
        self.github.merge(sha(2), ["apps/signal-engine/src/x.ts"])
        self.updater.check()
        self.assertEqual(
            self.system.systemctl(),
            [("start", "buoh-senales@1.service"), ("stop", "buoh-senales@1.service")],
        )
        self.assertEqual(self.system.units["buoh-senales@2.service"][0], "active")
        self.assertEqual(self.current(), f"versiones/{sha(1)}")
        self.assertEqual(self.signal.sent[-1], (False, f"deploy_failed {sha(2)}"))

    def test_la_api_se_reinicia_solo_si_cambia(self) -> None:
        self.first()
        self.system.start("buoh-ingesta@1.service")
        self.system.start(a.API)
        self.github.merge(sha(2), ["apps/web/src/x.tsx"])
        self.updater.check()
        self.assertEqual(self.system.systemctl(), [("restart", a.API)])
        self.assertEqual(self.updater.in_use(self.state()), {sha(1), sha(2)})
        self.assertTrue((self.root / a.VERSIONS / sha(1)).is_dir())

    def test_una_api_que_no_arranca_vuelve_a_la_version_anterior(self) -> None:
        self.first()
        self.system.start(a.API)
        self.system.crashes.add(sha(2))
        self.github.merge(sha(2), ["apps/api/src/x.ts"])
        self.updater.check()
        self.assertEqual(self.system.systemctl(), [("restart", a.API), ("restart", a.API)])
        self.assertEqual(self.current(), f"versiones/{sha(1)}")
        self.assertEqual(self.system.units[a.API][0], "active")
        self.assertEqual(self.signal.sent[-1], (False, f"deploy_failed {sha(2)}"))
        self.assertEqual(self.state().current, sha(1))

    def test_una_version_que_no_se_arma_se_borra_y_no_se_repite(self) -> None:
        self.first()
        self.system.build_fails = True
        self.github.merge(sha(2), ["apps/api/src/x.ts"])
        self.updater.check()
        self.assertFalse((self.root / a.VERSIONS / sha(2)).exists())
        self.assertEqual(self.current(), f"versiones/{sha(1)}")
        self.assertEqual(self.signal.sent[-1], (False, f"build_failed {sha(2)}"))
        self.updater.check()
        self.assertEqual(self.system.builds(), 2)
        # La orden <commit> la vuelve a armar (runbook, «La compilación de uno en uno»).
        self.system.build_fails = False
        self.assertTrue(self.updater.install(sha(2)))
        self.assertEqual(self.system.builds(), 3)
        self.assertEqual(self.current(), f"versiones/{sha(2)}")
        self.assertIsNone(self.state().failed)
        # Y desde ahí vuelve a seguir main, sin armarla otra vez.
        self.updater.check()
        self.assertEqual(self.system.builds(), 3)
        self.assertEqual(self.signal.sent[-1], (True, "unchanged"))

    def test_github_sin_responder_no_manda_senal(self) -> None:
        self.first()
        self.github.unavailable = True
        self.updater.check()
        self.assertEqual(len(self.signal.sent), 1)

    def test_guarda_la_actual_las_dos_anteriores_y_las_que_corren(self) -> None:
        self.first()
        self.system.start("buoh-ingesta@1.service")
        for n in range(2, 6):
            self.github.merge(sha(n), ["apps/web/src/x.tsx"])
            self.updater.check()
        kept = sorted(p.name for p in (self.root / a.VERSIONS).iterdir())
        # La captura sigue con la primera: la web no la cambia.
        self.assertEqual(kept, sorted([sha(1), sha(3), sha(4), sha(5)]))
        self.assertEqual(self.state().installed, (sha(1), sha(3), sha(4), sha(5)))

    def test_guarda_la_version_de_la_captura_que_arranco_tras_un_reinicio(self) -> None:
        self.first()
        self.github.merge(sha(2), ["apps/web/src/x.tsx"])
        self.updater.check()
        # El reinicio de los sábados: la captura arranca de actual, ya en la segunda.
        self.system.start("buoh-ingesta@1.service")
        for n in range(3, 7):
            self.github.merge(sha(n), ["apps/web/src/x.tsx"])
            self.updater.check()
        kept = sorted(p.name for p in (self.root / a.VERSIONS).iterdir())
        self.assertEqual(kept, sorted([sha(2), sha(4), sha(5), sha(6)]))

    def test_guarda_la_version_de_una_unidad_que_arranco_en_el_segundo_de_un_cambio(self) -> None:
        self.first()
        self.github.merge(sha(2), ["apps/web/src/x.tsx"])
        self.updater.check()
        # Arrancó de la primera justo antes de cambiar actual, en el mismo segundo.
        unit = "buoh-operaciones.service"
        self.system.start(unit)
        self.system.started[unit] = self.state().published[-1][1]
        for n in (3, 4):
            self.github.merge(sha(n), ["apps/web/src/x.tsx"])
            self.updater.check()
        kept = sorted(p.name for p in (self.root / a.VERSIONS).iterdir())
        self.assertEqual(kept, sorted([sha(1), sha(2), sha(3), sha(4)]))

    def test_sin_el_estado_de_una_unidad_no_quita_ninguna(self) -> None:
        self.first()
        output = self.system.output
        self.system.output = lambda args: None if args[-1] == a.API else output(args)  # type: ignore[method-assign]
        for n in range(2, 6):
            self.github.merge(sha(n), ["apps/web/src/x.tsx"])
            self.updater.check()
        self.assertEqual(len(list((self.root / a.VERSIONS).iterdir())), 5)

    def test_sin_estado_no_despliega_una_version_a_medio_armar(self) -> None:
        self.first()
        (self.root / a.VERSIONS / sha(2)).mkdir()
        (self.root / a.STATE_FILE).write_text("{}")
        self.assertTrue(self.updater.install(sha(2)))
        self.assertEqual(self.system.builds(), 2)
        self.assertTrue(self.updater.built(sha(2)))

    def test_sin_saber_de_que_version_corre_una_unidad_no_quita_ninguna(self) -> None:
        self.first()
        # Las operaciones no se reinician: una ejecución que arrancó antes de cualquier cambio.
        operaciones = "buoh-operaciones.service"
        self.system.start(operaciones)
        self.system.started[operaciones] = 1
        for n in range(2, 6):
            self.github.merge(sha(n), ["apps/market-data-worker/src/x.ts"])
            self.updater.check()
        self.assertEqual(len(list((self.root / a.VERSIONS).iterdir())), 5)

    def test_sin_estado_destraba_desde_actual_y_vuelve_a_ella_si_falla(self) -> None:
        self.first()
        self.system.start(a.API)
        self.github.merge(sha(2), ["apps/api/src/x.ts"])
        self.updater.check()
        (self.root / a.STATE_FILE).write_text("{}")
        self.system.crashes.add(sha(3))
        self.assertFalse(self.updater.install(sha(3)))
        self.assertEqual(self.current(), f"versiones/{sha(2)}")
        self.assertEqual(self.system.units[a.API][0], "active")
        # Sin la historia de actual, con la API en marcha, no quita ninguna.
        for commit in (sha(1), sha(2)):
            self.assertTrue((self.root / a.VERSIONS / commit).is_dir(), commit)
        self.assertEqual(self.state().current, sha(2))

    def test_un_commit_que_no_se_desplego_no_ocupa_una_de_las_anteriores(self) -> None:
        self.first()
        self.system.start(a.API)
        self.system.crashes.add(sha(2))
        self.github.merge(sha(2), ["apps/api/src/x.ts"])
        self.updater.check()
        self.system.crashes.clear()
        for n in (3, 4):
            self.github.merge(sha(n), ["apps/api/src/x.ts"])
            self.updater.check()
        kept = sorted(p.name for p in (self.root / a.VERSIONS).iterdir())
        self.assertEqual(kept, sorted([sha(1), sha(3), sha(4)]))

    def test_sin_estado_la_version_de_actual_cuenta_desde_su_enlace(self) -> None:
        self.first()
        linked = self.state().published[-1][1]
        os.utime(self.root / a.CURRENT, (linked, linked), follow_symlinks=False)
        recovered = self.updater.recover(sha(9))
        self.assertEqual(recovered.current, sha(1))
        self.assertEqual(recovered.published, ((sha(1), linked),))
        self.system.start(a.API)
        self.assertEqual(self.updater.in_use(recovered), {sha(1)})

    def test_la_marca_de_armada_no_viene_del_commit(self) -> None:
        archive = self.system.run

        def run(args: Sequence[str], *, cwd: Path, timeout_s: float) -> bool:
            ok = archive(args, cwd=cwd, timeout_s=timeout_s)
            if args[0] == "pnpm" and "install" in args:
                # Un armado que muere tras extraer un árbol con la marca.
                self.assertFalse((cwd / a.BUILT_MARK).exists())
                return False
            return ok

        self.system.run = run  # type: ignore[method-assign]
        self.github.merge(sha(1), ["apps/api/src/app.ts"])
        directory = self.root / a.VERSIONS / sha(1)
        original = self.updater._fetch

        def fetch(commit: str, target: Path) -> bool:
            done = original(commit, target)
            (target / a.BUILT_MARK).write_bytes(b"")
            return done

        self.updater._fetch = fetch  # type: ignore[method-assign]
        self.updater.check()
        self.assertFalse(directory.exists())

    def test_la_orden_con_un_commit_destraba(self) -> None:
        self.first()
        self.github.merge(sha(2), ["apps/api/src/x.ts"], owner=False)
        self.updater.check()
        calls = self.github.calls
        self.assertTrue(self.updater.install(sha(2)))
        self.assertEqual(self.github.calls, calls)
        self.assertEqual(self.current(), f"versiones/{sha(2)}")
        self.assertIsNone(self.state().blocked)
        self.github.merge(sha(3), ["apps/api/src/y.ts"])
        self.updater.check()
        self.assertEqual(self.current(), f"versiones/{sha(3)}")

    def test_un_estado_que_no_es_el_suyo_para(self) -> None:
        (self.root / a.STATE_FILE).write_text(json.dumps({"checked": sha(1)}))
        with self.assertRaises(a.UpdaterError):
            self.updater.check()


class PiecesTest(unittest.TestCase):
    def test_los_servicios_de_cada_cambio(self) -> None:
        self.assertEqual(
            a.changed_services({"apps/market-data-worker/src/x.ts"}),
            frozenset({"ingesta", "operaciones", "api", "senales"}),
        )
        self.assertEqual(a.changed_services({"apps/api/src/x.ts"}), {"operaciones", "api"})
        self.assertEqual(a.changed_services({"apps/web/src/x.tsx"}), {"api"})
        # La réplica de la API y el motor de señales usan el backtest (ADR-0025 §6; ADR-0026 §2):
        # sus cambios los vuelven a desplegar.
        self.assertEqual(
            a.changed_services({"apps/backtest/src/x.ts", "packages/strategy-sdk/src/y.ts"}),
            {"operaciones", "api", "senales"},
        )
        self.assertEqual(a.changed_services({"apps/backtest/test/x.ts"}), frozenset())
        # El motor de señales (PR 4 de ADR-0026 §13); sus migraciones las aplican las operaciones.
        self.assertEqual(a.changed_services({"apps/signal-engine/src/x.ts"}), {"senales"})
        self.assertEqual(
            a.changed_services({"apps/signal-engine/migrations/0002_x.sql"}),
            {"operaciones", "senales"},
        )
        self.assertEqual(
            a.changed_services(
                {"apps/signal-engine/test/x.test.ts", "apps/signal-engine/integration/y.test.ts"}
            ),
            frozenset(),
        )
        self.assertEqual(a.changed_services({"pnpm-lock.yaml"}), frozenset(a.SERVICES))
        self.assertEqual(
            a.changed_services({"apps/api/test/x.ts", "packages/domain/README.md", "infra/x"}),
            frozenset(),
        )
        self.assertEqual(a.changed_services(None), frozenset(a.SERVICES))

    def test_solo_cuenta_la_fusion_del_propietario_a_main(self) -> None:
        commit = sha(7)

        def pull(**changes: Any) -> dict[str, Any]:
            document = {
                "merged": True,
                "merge_commit_sha": commit,
                "merged_by": {"login": a.OWNER},
                "base": {"ref": "main", "repo": {"full_name": a.REPOSITORY}},
            }
            document.update(changes)
            return document

        class Transport:
            def __init__(self, document: dict[str, Any]) -> None:
                self.document = document

            def get(self, path: str) -> tuple[int, bytes]:
                if path.endswith(f"/commits/{commit}/pulls"):
                    return 200, json.dumps([{"merge_commit_sha": commit, "number": 5}]).encode()
                assert path.endswith("/pulls/5"), path
                return 200, json.dumps(self.document).encode()

        self.assertTrue(a.GitHub(Transport(pull())).merged_by_owner(commit))
        for changes in (
            {"merged_by": {"login": "otra"}},
            {"merged": False},
            {"merge_commit_sha": sha(8)},
            {"base": {"ref": "otra", "repo": {"full_name": a.REPOSITORY}}},
            {"base": {"ref": "main", "repo": {"full_name": "otra/buoh"}}},
        ):
            self.assertFalse(a.GitHub(Transport(pull(**changes))).merged_by_owner(commit), changes)

    def test_las_comprobaciones_tienen_que_estar_todas(self) -> None:
        class Transport:
            def get(self, path: str) -> tuple[int, bytes]:
                # GitHub dice que hay dos, y solo da una.
                runs = [{"name": "verify:pr", "status": "completed", "conclusion": "success"}]
                runs = runs if path.endswith("page=1") else []
                return 200, json.dumps({"total_count": 2, "check_runs": runs}).encode()

        with self.assertRaises(a.GitHubUnavailableError):
            a.GitHub(Transport()).checks(sha(1))

    def test_github_solo_en_las_rutas_del_repositorio(self) -> None:
        github = a.UrllibGitHub()
        for path in ("/repos/otro/buoh/branches/main", f"/repos/{a.REPOSITORY}/../x", "/x"):
            with self.assertRaises(ValueError):
                github.get(path)

    def test_la_orden_es_revisar_o_un_commit(self) -> None:
        self.assertEqual(a.main(["otra"]), 2)
        self.assertEqual(a.main([]), 2)


if __name__ == "__main__":
    unittest.main()
