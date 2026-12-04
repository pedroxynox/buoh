"""El actualizador del motor (PR 5c de ADR-0023 §14; ADR-0023 §9 y §13; ADR-0024 §9 y §11), con
una API de GitHub falsa y sin correr git, uv ni pnpm: no cambia de versión sin todas las
comprobaciones de CI en éxito, con un commit de la cadena que no es la fusión de un PR que fusionó
el propietario, también uno anterior a la última fusión, con un `main` que no desciende de lo
comprobado ni con una prueba que falla; arma una versión nueva con un cambio de `research/python` o
de `apps/backtest`, y no con uno de la documentación; y guarda la actual, las en uso y las dos
anteriores."""

import fcntl
import io
import json
import os
import shutil
import stat
import tarfile
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any, Final

import pytest

from buoh_research import updater as up
from buoh_research.contracts import canonical_json

NOW: Final = 1_796_000_000_000
BASE: Final = "0" * 40


def sha(number: int) -> str:
    return f"{number:040x}"


class Clock:
    def now_ms(self) -> int:
        return NOW


class FakeGitHub:
    """El repositorio como un grafo de commits, con sus archivos, sus PR y sus comprobaciones."""

    def __init__(self) -> None:
        self.parents: dict[str, list[str]] = {BASE: []}
        self.files: dict[str, list[str]] = {BASE: []}
        self.pulls: dict[str, list[dict[str, Any]]] = {}
        self.runs: dict[str, list[dict[str, Any]]] = {}
        self.head = BASE
        self.failing: set[str] = set()
        self.requests: list[str] = []
        self.after_checks: Callable[[], None] | None = None
        self._numbers = 100

    # -- Lo que hace el repositorio

    def commit(self, number: int, *parents: str, files: Sequence[str] = ()) -> str:
        commit = sha(number)
        self.parents[commit] = list(parents)
        self.files[commit] = list(files)
        return commit

    def merge(
        self,
        number: int,
        files: Sequence[str] = ("research/python/buoh_research/cycle.py",),
        *,
        by: str = up.OWNER,
        base: str = "main",
        checks: str = "success",
    ) -> str:
        """Un PR de una rama con un commit, fusionado en `main` con un commit de fusión."""
        branch = self.commit(number + 5000, self.head, files=files)
        merged = self.commit(number, self.head, branch)
        self.pull(merged, by=by, base=base)
        # El commit de la rama también está en el PR, sin ser su fusión.
        self.pulls.setdefault(branch, []).append(
            {"number": self._numbers, "merge_commit_sha": merged, "base": {"ref": base}}
        )
        self.check(merged, checks)
        self.head = merged
        return merged

    def push(self, number: int, files: Sequence[str] = ("research/python/x.py",)) -> str:
        """Un commit subido a `main` sin PR."""
        commit = self.commit(number, self.head, files=files)
        self.check(commit, "success")
        self.head = commit
        return commit

    def pull(self, commit: str, *, by: str = up.OWNER, base: str = "main") -> None:
        self._numbers += 1
        self.pulls.setdefault(commit, []).append(
            {
                "number": self._numbers,
                "merge_commit_sha": commit,
                "merged": True,
                "merged_by": {"login": by},
                "base": {"ref": base, "repo": {"full_name": up.REPOSITORY}},
            }
        )

    def check(self, commit: str, conclusion: str | None, status: str = "completed") -> None:
        self.runs[commit] = [
            {"name": name, "status": status, "conclusion": conclusion}
            for name in ("verify:pr", "test:integration", up.REQUIRED_CHECK)
        ]

    # -- La API

    def _ancestors(self, commit: str) -> set[str]:
        seen: set[str] = set()
        pending = [commit]
        while pending:
            current = pending.pop()
            if current not in seen:
                seen.add(current)
                pending.extend(self.parents[current])
        return seen

    def get(self, path: str) -> tuple[int, bytes]:
        self.requests.append(path)
        prefix = f"/repos/{up.REPOSITORY}"
        assert path.startswith(prefix)
        route = path.removeprefix(prefix)
        if any(route.startswith(item) for item in self.failing):
            return 500, b"{}"
        return 200, json.dumps(self._answer(route)).encode()

    def _answer(self, route: str) -> Any:
        if route == "/branches/main":
            return {"commit": {"sha": self.head}}
        if route.startswith("/compare/"):
            spec, _, query = route.removeprefix("/compare/").partition("?")
            base, head = spec.split("...")
            page = int(query.rsplit("&page=", 1)[1])
            new = self._ancestors(head) - self._ancestors(base)
            if base not in self._ancestors(head):
                status = "behind" if head in self._ancestors(base) else "diverged"
            else:
                status = "ahead"
            ordered = sorted(new)
            chunk = ordered[(page - 1) * 100 : page * 100]
            return {
                "status": status,
                "total_commits": len(new),
                "commits": [
                    {"sha": item, "parents": [{"sha": parent} for parent in self.parents[item]]}
                    for item in chunk
                ],
                "files": [{"filename": name} for item in sorted(new) for name in self.files[item]],
            }
        if route.startswith("/commits/") and route.endswith("/pulls"):
            commit = route.split("/")[2]
            return [
                {
                    "number": item["number"],
                    "merge_commit_sha": item["merge_commit_sha"],
                    "base": item["base"],
                }
                for item in self.pulls.get(commit, [])
            ]
        if route.startswith("/pulls/"):
            number = int(route.split("/")[2])
            for items in self.pulls.values():
                for item in items:
                    if item["number"] == number and "merged" in item:
                        return item
            return {"merged": False}
        if "/check-runs" in route:
            commit = route.split("/")[2]
            runs = self.runs.get(commit, [])
            if self.after_checks is not None:
                self.after_checks()
            return {"total_count": len(runs), "check_runs": runs}
        raise AssertionError(route)


class FakeRunner:
    """git, uv y pnpm, sin correrlos: `git archive` deja un árbol con `research/python`."""

    def __init__(self) -> None:
        self.calls: list[tuple[tuple[str, ...], Path]] = []
        self.failing: set[str] = set()
        # Las rutas del árbol que deja `git archive`: dos paquetes y una carpeta que no lo es.
        self.members = [
            "research/python/agenda.json",
            "apps/backtest/package.json",
            "packages/contracts/package.json",
            "packages/sin-paquete/README.md",
        ]

    def run(
        self, args: Sequence[str], *, cwd: Path, env: Mapping[str, str], timeout_s: float
    ) -> bool:
        call = tuple(args)
        self.calls.append((call, cwd))
        if any(item in " ".join(call) for item in self.failing):
            return False
        if "archive" in call:
            output = next(item for item in call if item.startswith("--output="))
            buffer = io.BytesIO()
            with tarfile.open(fileobj=buffer, mode="w") as tar:
                data = b"{}"
                for name in self.members:
                    info = tarfile.TarInfo(name)
                    info.size = len(data)
                    tar.addfile(info, io.BytesIO(data))
            Path(output.removeprefix("--output=")).write_bytes(buffer.getvalue())
        if call[:2] == ("uv", "sync"):
            assert env["UV_PROJECT_ENVIRONMENT"].endswith(
                ".venv-pruebas" if "--group" in call else ".venv"
            )
            assert env["UV_PYTHON_PREFERENCE"] == "only-managed"
            # `UV_NO_CONFIG` ignoraría `[tool.uv]` de `pyproject.toml`, y uv no usa un entorno
            # virtual heredado.
            assert "UV_NO_CONFIG" not in env
            assert "VIRTUAL_ENV" not in env
        return True

    def commands(self) -> list[tuple[str, ...]]:
        return [call for call, _cwd in self.calls]


class Harness:
    def __init__(self, tmp_path: Path) -> None:
        self.root = tmp_path / "motor"
        self.github = FakeGitHub()
        self.runner = FakeRunner()
        self.updater = up.Updater(
            self.root,
            github=up.GitHub(self.github),
            runner=self.runner,
            clock=Clock(),
            environment={"PATH": "/usr/bin", "VIRTUAL_ENV": "/otro/.venv"},
        )
        self.in_use = tmp_path / "en-uso.json"

    def install(self, commit: str = BASE) -> None:
        assert self.updater.install(commit)
        self.updater.run_tests(None)
        assert self.current() == commit

    def current(self) -> str | None:
        versions = up.installed_versions(self.root)
        return None if versions is None else versions[0]

    def last(self) -> dict[str, Any] | None:
        return up.last_update(self.root)

    def cycle(self) -> None:
        """Una vuelta del actualizador: `revisar` y después `probar`."""
        self.updater.check()
        self.updater.run_tests(up.in_use_versions(self.in_use))

    def state(self) -> up.UpdaterState:
        state = self.updater.load()
        assert state is not None
        return state


@pytest.fixture
def harness(tmp_path: Path) -> Harness:
    created = Harness(tmp_path)
    created.install()
    created.runner.calls.clear()
    return created


def test_instala_una_fusion_del_propietario_con_ci_en_verde(harness: Harness) -> None:
    merged = harness.github.merge(1)
    harness.cycle()
    assert harness.current() == merged
    assert harness.last() == {
        "checked_at_utc": "2026-11-30T00:53:20.000Z",
        "code": None,
        "commit": merged,
        "result": "installed",
    }
    # `actual` apunta a la versión, y cada paso es el de ADR-0023 §9 y ADR-0024 §9.
    assert (harness.root / up.CURRENT).resolve() == harness.updater.version_dir(merged)
    commands = harness.runner.commands()
    assert any(up.CLONE_URL in call and merged in call for call in commands)
    assert ("uv", "sync", "--locked", "--no-build", "--no-dev") in commands
    assert ("uv", "sync", "--locked", "--no-build", "--no-dev", "--group", "test") in commands
    install = next(call for call in commands if call[:2] == ("pnpm", "install"))
    assert "--frozen-lockfile" in install
    assert "--ignore-scripts" in install
    assert f"--filter={up.BACKTEST_FILTER}" in install
    # El actualizador no compila ni ejecuta nada de `apps/backtest`: lo hace la unidad de
    # `COMPILE_UNIT`, con otro usuario, que solo puede escribir las carpetas `dist/`.
    assert not any(call[:1] == ("pnpm",) and call != install for call in commands)
    version = harness.updater.version_dir(merged)
    group = (harness.root / up.VERSIONS).stat().st_gid
    for package in ("apps/backtest", "packages/contracts"):
        dist = (version / package / "dist").lstat()
        assert stat.S_ISDIR(dist.st_mode)
        assert stat.S_IMODE(dist.st_mode) == 0o775
        assert dist.st_gid == group
    assert not (version / "packages" / "sin-paquete" / "dist").exists()
    tests = [call for call in commands if "pytest" in call or call[:1] == ("systemctl",)]
    assert tests[0] == ("systemctl", "start", f"buoh-motor-compilar@{merged}.service")
    assert tests[1][1:] == ("-m", "pytest", "-q")
    assert tests[1][0].endswith("research/python/.venv-pruebas/bin/python")
    # Sin otro commit en `main`, no arma nada y no pregunta más que por `main`.
    harness.runner.calls.clear()
    harness.github.requests.clear()
    harness.cycle()
    assert harness.runner.calls == []
    assert harness.github.requests == [f"/repos/{up.REPOSITORY}/branches/main"]
    assert harness.last() is not None
    assert harness.last()["result"] == "unchanged"  # type: ignore[index]


def test_un_cambio_de_apps_backtest_tambien_arma_y_uno_de_la_documentacion_no(
    harness: Harness,
) -> None:
    docs = harness.github.merge(1, files=("docs/plan/x.md", "README.md"))
    harness.cycle()
    assert harness.current() == BASE
    assert harness.runner.calls == []
    assert harness.state().checked == docs
    assert harness.last()["result"] == "unchanged"  # type: ignore[index]
    backtest = harness.github.merge(2, files=("apps/backtest/src/encargo.ts",))
    harness.cycle()
    assert harness.current() == backtest
    lock = harness.github.merge(3, files=("pnpm-lock.yaml",))
    harness.cycle()
    assert harness.current() == lock


@pytest.mark.parametrize("status", ["in_progress", "queued"])
def test_con_las_comprobaciones_sin_terminar_espera(harness: Harness, status: str) -> None:
    merged = harness.github.merge(1)
    harness.github.check(merged, None, status)
    harness.cycle()
    assert harness.current() == BASE
    assert harness.state().checked == BASE
    assert harness.last()["result"] == "unchanged"  # type: ignore[index]
    harness.github.check(merged, "success")
    harness.cycle()
    assert harness.current() == merged


def test_sin_la_comprobacion_de_research_python_espera(harness: Harness) -> None:
    merged = harness.github.merge(1)
    harness.github.runs[merged] = harness.github.runs[merged][:2]
    harness.cycle()
    assert harness.current() == BASE
    assert harness.state().blocked is None


def _assert_blocked(harness: Harness, code: str) -> None:
    assert harness.current() == BASE
    assert harness.last() == {
        "checked_at_utc": "2026-11-30T00:53:20.000Z",
        "code": code,
        "commit": None,
        "result": "rejected",
    }
    assert harness.state().blocked is not None
    # No vuelve a actualizarse solo, ni pregunta a GitHub, aunque llegue otra fusión.
    harness.github.requests.clear()
    harness.github.merge(90)
    harness.cycle()
    assert harness.github.requests == []
    assert harness.current() == BASE
    assert harness.last()["code"] == code  # type: ignore[index]


@pytest.mark.parametrize("conclusion", ["failure", "cancelled", "skipped", "timed_out"])
def test_una_comprobacion_que_no_termina_con_exito_lo_detiene(
    harness: Harness, conclusion: str
) -> None:
    merged = harness.github.merge(1)
    harness.github.runs[merged][0]["conclusion"] = conclusion
    harness.cycle()
    _assert_blocked(harness, "checks_not_passed")


def test_una_fusion_de_otra_cuenta_lo_detiene(harness: Harness) -> None:
    harness.github.merge(1, by="kiro-agent[bot]")
    harness.cycle()
    _assert_blocked(harness, "not_merged_by_owner")


def test_un_pr_a_otra_rama_no_cuenta(harness: Harness) -> None:
    harness.github.merge(1, base="otra")
    harness.cycle()
    _assert_blocked(harness, "not_merged_by_owner")


def test_el_commit_de_prueba_de_un_pr_abierto_no_cuenta(harness: Harness) -> None:
    # GitHub da un `merge_commit_sha` también a un PR abierto: el de su fusión de prueba.
    merged = harness.github.merge(1)
    for item in harness.github.pulls[merged]:
        item["merged"] = False
    harness.cycle()
    _assert_blocked(harness, "not_merged_by_owner")


def test_un_commit_sin_pr_anterior_a_la_ultima_fusion_lo_detiene(harness: Harness) -> None:
    # Un commit subido a `main` sin PR, y después una fusión del propietario: la cadena entera
    # cuenta, no solo el último commit.
    harness.github.push(1)
    harness.github.merge(2)
    harness.cycle()
    _assert_blocked(harness, "not_merged_by_owner")


def test_el_commit_de_la_rama_de_un_pr_no_cuenta(harness: Harness) -> None:
    merged = harness.github.merge(1)
    branch = harness.github.parents[merged][1]
    harness.github.head = branch
    harness.github.check(branch, "success")
    harness.cycle()
    _assert_blocked(harness, "not_merged_by_owner")


def test_un_main_reescrito_lo_detiene(harness: Harness) -> None:
    harness.install(harness.github.merge(1))
    # Un push forzado deja `main` en otra historia, que no desciende de la instalada.
    other = harness.github.commit(2, BASE)
    harness.github.pull(other)
    harness.github.check(other, "success")
    harness.github.head = other
    harness.cycle()
    assert harness.last()["code"] == "not_first_parent_descendant"  # type: ignore[index]
    assert harness.state().blocked is not None


def test_lo_comprobado_solo_por_el_segundo_padre_no_desciende(harness: Harness) -> None:
    # `main` vuelve a una historia vieja y fusiona la comprobada como rama: lo comprobado no está
    # en su cadena de primeros padres.
    side = harness.github.commit(1)
    harness.github.pull(side)
    merged = harness.github.commit(2, side, BASE)
    harness.github.pull(merged)
    harness.github.check(merged, "success")
    harness.github.head = merged
    harness.cycle()
    assert harness.last()["code"] == "not_first_parent_descendant"  # type: ignore[index]


@pytest.mark.parametrize("route", ["/branches", "/compare", "/commits", "/pulls"])
def test_sin_github_lo_vuelve_a_intentar(harness: Harness, route: str) -> None:
    merged = harness.github.merge(1)
    harness.github.failing = {route}
    harness.cycle()
    assert harness.last()["code"] == "github_unavailable"  # type: ignore[index]
    assert harness.state().blocked is None
    assert harness.state().checked == BASE
    harness.github.failing = set()
    harness.cycle()
    assert harness.current() == merged


def test_recuerda_los_commits_comprobados(harness: Harness) -> None:
    first = harness.github.merge(1)
    harness.github.check(first, None, "in_progress")
    harness.cycle()
    pulls = sum("/pulls" in path for path in harness.github.requests)
    assert pulls > 0
    # Mientras espera CI, tampoco vuelve a preguntar.
    harness.github.requests.clear()
    harness.cycle()
    assert not any(path.endswith("/pulls") for path in harness.github.requests)
    harness.github.check(first, "success")
    harness.cycle()
    assert harness.current() == first
    # La cadena ya comprobada no vuelve a preguntar por sus PR.
    second = harness.github.merge(2)
    harness.github.requests.clear()
    harness.cycle()
    assert harness.current() == second
    asked = [path for path in harness.github.requests if path.endswith("/pulls")]
    assert asked == [f"/repos/{up.REPOSITORY}/commits/{second}/pulls"]


def test_una_version_que_no_se_arma_no_se_vuelve_a_armar_hasta_otro_commit(
    harness: Harness,
) -> None:
    merged = harness.github.merge(1)
    harness.runner.failing = {"pnpm install"}
    harness.cycle()
    assert harness.current() == BASE
    assert harness.last()["code"] == "build_failed"  # type: ignore[index]
    assert not harness.updater.version_dir(merged).exists()
    harness.runner.calls.clear()
    harness.cycle()
    assert harness.runner.calls == []
    assert harness.last()["code"] == "build_failed"  # type: ignore[index]
    # Un commit nuevo, aunque sea de documentación, arma la versión pendiente.
    harness.runner.failing = set()
    docs = harness.github.merge(2, files=("docs/x.md",))
    harness.cycle()
    assert harness.current() == docs


@pytest.mark.parametrize("failing", ["-m pytest", "systemctl start"])
def test_una_prueba_que_falla_no_cambia_la_version(harness: Harness, failing: str) -> None:
    merged = harness.github.merge(1)
    harness.runner.failing = {failing}
    harness.cycle()
    assert harness.current() == BASE
    assert (harness.root / up.CURRENT).resolve() == harness.updater.version_dir(BASE)
    assert harness.last()["code"] == "tests_failed"  # type: ignore[index]
    assert not harness.updater.version_dir(merged).exists()
    assert harness.state().blocked is None


def test_instalar_destraba_desde_un_commit_revisado(harness: Harness) -> None:
    harness.github.merge(1, by="otra")
    harness.cycle()
    assert harness.state().blocked is not None
    reviewed = harness.github.head
    harness.install(reviewed)
    assert harness.state().blocked is None
    nxt = harness.github.merge(2)
    harness.cycle()
    assert harness.current() == nxt


def test_revisar_sin_instalar_antes_es_un_error(tmp_path: Path) -> None:
    updater = Harness(tmp_path).updater
    with pytest.raises(up.UpdaterError):
        updater.check()


def test_guarda_la_actual_las_en_uso_y_las_dos_anteriores(harness: Harness) -> None:
    installed = [BASE]
    for number in range(1, 6):
        installed.append(harness.github.merge(number))
        if number == 2:
            # El motor tiene una búsqueda en curso con la segunda.
            harness.in_use.write_bytes(up.in_use_document([installed[2]]))
        harness.cycle()
    versions = up.installed_versions(harness.root)
    assert versions is not None
    assert versions == (installed[5], (installed[2], installed[3], installed[4], installed[5]))
    kept = sorted(path.name for path in (harness.root / up.VERSIONS).iterdir())
    assert kept == sorted(versions[1])


def test_sin_el_archivo_de_las_versiones_en_uso_no_quita_ninguna(harness: Harness) -> None:
    for number in range(1, 5):
        harness.github.merge(number)
        harness.cycle()
    versions = up.installed_versions(harness.root)
    assert versions is not None
    assert len(versions[1]) == 5
    harness.in_use.write_bytes(b"{}")
    harness.github.merge(5)
    harness.cycle()
    assert len(up.installed_versions(harness.root)[1]) == 6  # type: ignore[index]


@pytest.mark.parametrize(
    "document",
    [
        {
            "checked_at_utc": "2026-11-30T00:00:00.000Z",
            "code": None,
            "commit": None,
            "result": "installed",
        },
        {
            "checked_at_utc": "2026-11-30T00:00:00.000Z",
            "code": "build_failed",
            "commit": None,
            "result": "rejected",
        },
        {
            "checked_at_utc": "2026-11-30T00:00:00.000Z",
            "code": None,
            "commit": None,
            "result": "failed",
        },
        {"checked_at_utc": "ayer", "code": None, "commit": None, "result": "unchanged"},
        {
            "checked_at_utc": "2026-11-30T00:00:00.000Z",
            "code": None,
            "commit": None,
            "result": "otro",
        },
        {
            "checked_at_utc": "2026-11-30T00:00:00.000Z",
            "code": None,
            "commit": None,
            "result": "unchanged",
            "x": 1,
        },
    ],
)
def test_una_ultima_comprobacion_que_no_cumple_sus_reglas_no_se_lee(
    tmp_path: Path, document: dict[str, Any]
) -> None:
    (tmp_path / up.LAST_UPDATE_FILE).write_bytes(canonical_json(document))
    assert up.last_update(tmp_path) is None


def test_un_estado_que_no_es_el_suyo_es_un_error(harness: Harness) -> None:
    path = harness.root / "actualizador.json"
    path.write_bytes(path.read_bytes().replace(b'"pending":false', b'"pending":0'))
    with pytest.raises(up.UpdaterError):
        harness.updater.check()


def test_el_cliente_de_github_solo_pide_las_rutas_del_repositorio() -> None:
    client = up.UrllibGitHub()
    for path in (
        "/repos/otro/repo/branches/main",
        "/user",
        "/repos/pedroxynox/buoh/../x",
        "/repos/pedroxynox/buoh/%2e%2e/x",
        "/repos/pedroxynox/buoh/./branches/main",
        "/repos/pedroxynox/buoh/branches/main#x",
    ):
        with pytest.raises(ValueError, match="repositorio"):
            client.get(path)


def test_instalar_una_version_lista_no_la_rearma(harness: Harness) -> None:
    # Volver a una versión anterior, o repetir el script, no borra la carpeta desde la que corre
    # el motor (ADR-0023 §8).
    first = harness.github.merge(1)
    harness.cycle()
    second = harness.github.merge(2)
    harness.cycle()
    assert harness.current() == second
    harness.runner.calls.clear()
    assert harness.updater.install(first)
    assert harness.runner.calls == []
    assert harness.current() == first
    assert harness.updater.version_dir(first).is_dir()
    assert harness.updater.version_dir(second).is_dir()
    assert harness.last()["commit"] == first  # type: ignore[index]
    # Y sigue desde ella: la cadena de la fusión siguiente pasa por la segunda.
    third = harness.github.merge(3)
    harness.cycle()
    assert harness.current() == third
    with pytest.raises(up.UpdaterError):
        harness.updater.build(second)


def test_instalar_con_un_estado_ilegible_empieza_otro_con_las_versiones_listas(
    harness: Harness,
) -> None:
    merged = harness.github.merge(1)
    harness.cycle()
    (harness.root / "actualizador.json").write_bytes(b"{")
    with pytest.raises(up.UpdaterError):
        harness.updater.check()
    assert harness.updater.install(BASE)
    assert harness.state().installed == (merged, BASE)
    assert harness.current() == BASE


def test_instalar_con_otra_orden_corriendo_sale_con_1(harness: Harness) -> None:
    with (harness.root / ".bloqueo").open("a") as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        assert up.main(["instalar", "--raiz", str(harness.root), "--commit", BASE]) == 1
        assert up.main(["revisar", "--raiz", str(harness.root)]) == 0


def test_una_cancelacion_por_otra_fusion_entre_medias_no_lo_detiene(harness: Harness) -> None:
    merged = harness.github.merge(1)
    harness.github.runs[merged][0]["conclusion"] = "cancelled"

    def merge_again() -> None:
        harness.github.after_checks = None
        harness.github.merge(2)

    harness.github.after_checks = merge_again
    harness.cycle()
    assert harness.state().blocked is None
    assert harness.last()["result"] == "unchanged"  # type: ignore[index]
    harness.cycle()
    assert harness.current() == harness.github.head


def test_un_arbol_con_una_ruta_fuera_de_su_carpeta_no_se_arma(harness: Harness) -> None:
    harness.github.merge(1)
    harness.runner.members.append("../fuera.txt")
    harness.cycle()
    assert harness.last()["code"] == "build_failed"  # type: ignore[index]
    assert not (harness.root / up.VERSIONS / "fuera.txt").exists()
    assert not (harness.root / "fuera.txt").exists()


def test_las_carpetas_dist_llevan_el_grupo_de_versiones(harness: Harness) -> None:
    # En el VPS, `versiones/` es del grupo del usuario que compila, que no es el del actualizador.
    others = [group for group in os.getgroups() if group != os.getegid()]
    if not others:
        pytest.skip("sin otro grupo para el proceso")
    os.chown(harness.root / up.VERSIONS, -1, others[0])
    merged = harness.github.merge(1)
    harness.cycle()
    assert harness.current() == merged
    dist = harness.updater.version_dir(merged) / "apps" / "backtest" / "dist"
    assert dist.stat().st_gid == others[0]


def test_un_arbol_que_ya_trae_dist_no_se_arma(harness: Harness) -> None:
    # La carpeta `dist/` es la que puede escribir el usuario que compila: tiene que ser nueva, con
    # su grupo y sus permisos, no una del árbol.
    merged = harness.github.merge(1)
    harness.runner.members.append("apps/backtest/dist/index.js")
    harness.cycle()
    assert harness.last()["code"] == "build_failed"  # type: ignore[index]
    assert not harness.updater.version_dir(merged).exists()


class _Response:
    def __init__(self, status: int, body: bytes) -> None:
        self.status = status
        self._body = body

    def read(self, amount: int) -> bytes:
        return self._body[:amount]

    def release_conn(self) -> None:
        pass

    def close(self) -> None:
        pass


class _Pool:
    """El grupo de conexiones de urllib3, sin red: responde con el repositorio falso."""

    def __init__(self, github: FakeGitHub) -> None:
        self.github = github
        self.paths: list[str] = []

    def urlopen(self, method: str, path: str, **options: Any) -> _Response:
        assert method == "GET"
        assert options["redirect"] is False
        assert options["assert_same_host"] is True
        self.paths.append(path)
        return _Response(*self.github.get(path))


def test_el_cliente_real_de_github_pide_cada_ruta_del_actualizador(tmp_path: Path) -> None:
    # Las rutas pasan por las guardas de `UrllibGitHub`, también la de la comparación, con sus
    # tres puntos.
    harness = Harness(tmp_path)
    client = up.UrllibGitHub()
    pool = _Pool(harness.github)
    setattr(client, "_pool", pool)  # noqa: B010
    harness.updater = up.Updater(
        harness.root,
        github=up.GitHub(client),
        runner=harness.runner,
        clock=Clock(),
        environment={"PATH": "/usr/bin"},
    )
    harness.install()
    merged = harness.github.merge(1)
    harness.cycle()
    assert harness.current() == merged
    routes = {path.removeprefix(f"/repos/{up.REPOSITORY}").split("/")[1] for path in pool.paths}
    assert routes == {"branches", "compare", "commits", "pulls"}


def test_revisar_despues_de_volver_a_una_anterior_no_rearma_la_de_main(harness: Harness) -> None:
    first = harness.github.merge(1)
    harness.cycle()
    second = harness.github.merge(2)
    harness.cycle()
    assert harness.updater.install(first)
    harness.runner.calls.clear()
    # `main` sigue en la segunda, ya lista: vuelve a ser la actual, sin rearmarla.
    harness.cycle()
    assert harness.runner.calls == []
    assert harness.current() == second
    assert harness.last()["commit"] == second  # type: ignore[index]
    # La vuelta siguiente no vuelve a publicarla ni arma nada.
    harness.cycle()
    assert harness.runner.calls == []
    assert harness.last()["result"] == "unchanged"  # type: ignore[index]
    # `instalar` de la actual, con `main` más adelante solo con documentos, tampoco arma `main`.
    harness.github.merge(3, files=("docs/x.md",))
    assert harness.updater.install(second)
    harness.cycle()
    assert harness.runner.calls == []
    assert harness.current() == second


def test_una_version_lista_sin_carpeta_se_vuelve_a_armar(harness: Harness) -> None:
    first = harness.github.merge(1)
    harness.cycle()
    second = harness.github.merge(2)
    harness.cycle()
    shutil.rmtree(harness.updater.version_dir(first))
    assert harness.updater.install(first)
    harness.updater.run_tests(None)
    assert harness.current() == first
    assert harness.updater.version_dir(first).is_dir()
    assert harness.updater.version_dir(second).is_dir()
