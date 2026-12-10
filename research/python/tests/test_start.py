"""La orden que arranca el servicio (PR 5c de ADR-0023 §14; ADR-0023 §8 y §9): corre solo desde una
versión lista del actualizador, sigue con la versión de la búsqueda en curso más vieja que sigue
instalada, deja las versiones en uso para el actualizador, lee las credenciales de la carpeta de
systemd y arma el ciclo con la caché, la carpeta de los encargos y el commit de su versión."""

import dataclasses
import errno
import json
import shutil
from pathlib import Path
from typing import Any, Final

import pytest

from buoh_research import config as cf
from buoh_research import journal as jn
from buoh_research import start as st
from buoh_research import updater as up
from buoh_research.agenda import AGENDA_PATH
from buoh_research.contracts import canonical_json
from buoh_research.cycle import Engine
from buoh_research.series import SeriesLoader
from buoh_research.storage import ListedObject

NOW: Final = 1_796_000_000_000
C0: Final = "a" * 40
C1: Final = "b" * 40
GONE: Final = "c" * 40
TOKEN: Final = "buoh_motor_" + "A" * 43


class Clock:
    def now_ms(self) -> int:
        return NOW


class Bucket:
    def put_if_absent(self, key: str, data: bytes) -> bool:
        return True

    def copy_if_absent(self, source_key: str, key: str) -> bool:
        return True

    def get(self, key: str, max_bytes: int) -> bytes:
        raise AssertionError(key)

    def list_prefix(self, prefix: str, *, delimiter: bool = False) -> tuple[ListedObject, ...]:
        return ()


class Layout:
    def __init__(self, tmp_path: Path) -> None:
        self.versions = tmp_path / "motor"
        self.state = tmp_path / "estado"
        for commit in (C0, C1):
            python = self.versions / up.VERSIONS / commit / "research" / "python"
            python.mkdir(parents=True)
            shutil.copy(AGENDA_PATH, python / "agenda.json")
        (self.versions / up.INSTALLED_FILE).write_bytes(
            canonical_json(
                {
                    "current": C1,
                    "format": up.INSTALLED_FORMAT,
                    "format_version": up.FORMAT_VERSION,
                    "installed": [C0, C1],
                }
            )
        )
        self.config = tmp_path / "motor.json"
        self.config.write_text(
            json.dumps(
                {
                    "account_id": "01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e5f",
                    "api_origin": "https://buoh-api.onrender.com",
                    "cache_dir": str(tmp_path / "cache"),
                    "jobs_dir": str(tmp_path / "encargos"),
                    "processes": 2,
                    "r2_endpoint": "https://cuenta.r2.cloudflarestorage.com",
                    "state_dir": str(self.state),
                    "versions_dir": str(self.versions),
                    "work_dir": str(tmp_path / "trabajo"),
                }
            )
        )
        self.credentials = tmp_path / "credenciales"
        self.credentials.mkdir()
        (self.credentials / cf.API_CREDENTIAL).write_text(TOKEN + "\n")
        (self.credentials / cf.CAPTURE_CREDENTIAL).write_text(
            json.dumps({"access_key_id": "lectura0123456789ab", "secret_access_key": "S" * 64})
        )
        (self.credentials / cf.RESEARCH_CREDENTIAL).write_text(
            json.dumps({"access_key_id": "investigacion012345", "secret_access_key": "T" * 64})
        )
        self.engines: list[Engine] = []
        self.notes: list[Notes] = []
        self.execs: list[tuple[str, list[str]]] = []
        self.chdirs: list[Path] = []
        self.clients: list[cf.EngineCredentials] = []

    def code(self, commit: str) -> Path:
        return self.versions / up.VERSIONS / commit

    def journal(self, *running: str | None) -> None:
        journal = jn.Journal(1_795_996_800_000, 1_795_996_800_000)
        for index, commit in enumerate(running):
            search = "sha256:" + f"{index}" * 64
            journal.searches[search] = jn.SearchEntry(
                search,
                "1.0.0",
                "R_100",
                "ticks",
                NOW - 1000 + index,
                NOW,
                "running",
                engine_commit=commit,
            )
        self.state.mkdir(parents=True, exist_ok=True)
        (self.state / "registro.json").write_bytes(jn.journal_document(journal, NOW))

    def main(self, commit: str, *extra: str, credentials: bool = True) -> int:
        def make_clients(config: cf.EngineConfig, given: cf.EngineCredentials) -> Any:
            self.clients.append(given)
            return cf.EngineClients(api=object(), capture=Bucket(), research=Bucket())  # type: ignore[arg-type]

        return st.main(
            ["--config", str(self.config), *extra],
            code_root=self.code(commit),
            environ={"CREDENTIALS_DIRECTORY": str(self.credentials)} if credentials else {},
            execv=lambda path, args: self.execs.append((path, args)),
            chdir=self.chdirs.append,
            make_clients=make_clients,
            run=self.engines.append,
        )


class Notes:
    """El proceso de las notas, sin arrancarlo."""

    def __init__(self, config: Path) -> None:
        self.config = config
        self.stopped = False

    def terminate(self) -> None:
        self.stopped = True

    def wait(self, timeout: float | None = None) -> int:
        return 0


@pytest.fixture
def layout(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Layout:
    monkeypatch.setattr(st, "SystemClock", Clock)
    created = Layout(tmp_path)

    def start(config: Path) -> Notes:
        notes = Notes(config)
        created.notes.append(notes)
        return notes

    monkeypatch.setattr(st, "start_note_writer", start)
    return created


def test_arma_el_ciclo_con_la_cache_los_encargos_y_el_commit_de_su_version(
    layout: Layout, tmp_path: Path
) -> None:
    assert layout.main(C1) == 0
    assert layout.execs == []
    (engine,) = layout.engines
    context = engine.context
    assert context.commit == C1
    assert context.processes == 2
    assert context.state_dir == layout.state
    loader = context.view_loader
    assert isinstance(loader, SeriesLoader)
    assert loader.version == C1
    assert loader.cache_root == tmp_path / "cache"
    assert loader.jobs_folder == tmp_path / "encargos"
    assert context.current_version is not None
    assert context.current_version() == C1
    assert context.last_update is not None
    assert context.last_update() is None
    # Las tres credenciales, de la carpeta de systemd.
    (credentials,) = layout.clients
    assert credentials.api_token == TOKEN
    # Las versiones en uso, para el actualizador.
    assert up.in_use_versions(layout.state / st.IN_USE_FILE) == frozenset({C1})
    # El proceso de las notas, con la misma configuración, parado al salir el ciclo.
    assert context.notes_dir == layout.state / "notas"
    (notes,) = layout.notes
    assert notes.config == layout.config
    assert notes.stopped


def test_sigue_con_la_version_de_la_busqueda_en_curso_mas_vieja(layout: Layout) -> None:
    layout.journal(GONE, C0, C1)
    assert layout.main(C1) == 0
    assert layout.engines == []
    python = str(layout.code(C0) / "research/python/.venv/bin/python")
    assert layout.execs == [
        (python, [python, "-m", "buoh_research.start", "--config", str(layout.config), "--elegida"])
    ]
    assert layout.chdirs == [layout.code(C0) / "research" / "python"]
    # La elegida ya no vuelve a elegir, aunque el registro cambie entre medias, y guarda como en
    # uso las de todas las búsquedas en curso.
    assert layout.main(C0, "--elegida") == 0
    assert layout.main(C1, "--elegida") == 0
    assert len(layout.execs) == 1
    assert [engine.context.commit for engine in layout.engines] == [C0, C1]
    assert up.in_use_versions(layout.state / st.IN_USE_FILE) == frozenset({C0, C1, GONE})


def test_una_busqueda_de_una_version_que_ya_no_esta_no_cambia_la_version(layout: Layout) -> None:
    layout.journal(GONE, None)
    assert layout.main(C1) == 0
    assert layout.execs == []
    assert layout.engines[0].context.commit == C1


def test_sin_busquedas_en_curso_arranca_la_actual(layout: Layout) -> None:
    # Una versión anterior, arrancada a mano, pasa a la actual.
    assert layout.main(C0) == 0
    assert [path for path, _args in layout.execs] == [
        str(layout.code(C1) / "research/python/.venv/bin/python")
    ]


def test_fuera_de_una_version_lista_no_arranca(
    layout: Layout, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    outside = tmp_path / "clon" / C1
    outside.mkdir(parents=True)
    assert st.main(["--config", str(layout.config)], code_root=outside) == 1
    assert "versión lista" in capsys.readouterr().err
    # Una carpeta de versiones sin esa versión entre las listas, tampoco.
    (layout.code(GONE) / "research" / "python").mkdir(parents=True)
    assert layout.main(GONE) == 1
    assert layout.engines == []


def test_sin_la_carpeta_de_las_credenciales_no_arranca(
    layout: Layout, capsys: pytest.CaptureFixture[str]
) -> None:
    assert layout.main(C1, credentials=False) == 1
    assert "CREDENTIALS_DIRECTORY" in capsys.readouterr().err
    assert layout.engines == []


def test_un_fallo_no_muestra_su_mensaje(layout: Layout, capsys: pytest.CaptureFixture[str]) -> None:
    def broken(_engine: Engine) -> None:
        raise RuntimeError("https://cuenta.r2.cloudflarestorage.com")

    code = st.main(
        ["--config", str(layout.config)],
        code_root=layout.code(C1),
        environ={"CREDENTIALS_DIRECTORY": str(layout.credentials)},
        make_clients=lambda *_args: cf.EngineClients(
            api=object(),  # type: ignore[arg-type]
            capture=Bucket(),  # type: ignore[arg-type]
            research=Bucket(),  # type: ignore[arg-type]
        ),
        run=broken,
    )
    assert code == 1
    error = capsys.readouterr().err
    assert "RuntimeError" in error
    assert "cuenta" not in error


def test_un_oserror_muestra_su_errno_sin_su_mensaje(
    layout: Layout, capsys: pytest.CaptureFixture[str]
) -> None:
    # Como el fallo del 2026-12-08 a las 06:45:16 UTC, que solo dejó `buoh-motor: OSError`.
    def broken(_engine: Engine) -> None:
        raise OSError(errno.ENOSPC, "No space left on device", "/srv/cuenta.r2")

    code = st.main(
        ["--config", str(layout.config)],
        code_root=layout.code(C1),
        environ={"CREDENTIALS_DIRECTORY": str(layout.credentials)},
        make_clients=lambda *_args: cf.EngineClients(
            api=object(),  # type: ignore[arg-type]
            capture=Bucket(),  # type: ignore[arg-type]
            research=Bucket(),  # type: ignore[arg-type]
        ),
        run=broken,
    )
    assert code == 1
    assert capsys.readouterr().err.endswith(f"buoh-motor: OSError (errno {errno.ENOSPC} ENOSPC)\n")


def test_una_busqueda_que_paso_su_tope_no_retiene_su_version(layout: Layout) -> None:
    # Ninguna versión espera más de 48 horas (ADR-0023 §9).
    journal = jn.Journal(1_795_996_800_000, 1_795_996_800_000)
    search = "sha256:" + "9" * 64
    journal.searches[search] = jn.SearchEntry(
        search,
        "1.0.0",
        "R_100",
        "ticks",
        NOW - 48 * 3_600_000 - 1,
        NOW,
        "running",
        engine_commit=C0,
    )
    assert st.choose_version(C1, (C0, C1), journal, NOW) == C1
    assert st.choose_version(C1, (C0, C1), journal, NOW - 1) == C0


def test_la_carpeta_de_la_version_es_la_raiz_de_su_arbol() -> None:
    """`buoh-motor` arranca sin `code_root`: la carpeta es la de su commit, con `research/python`
    dentro, como la deja el actualizador (`versiones/<commit>`)."""
    assert (
        Path(st.__file__).resolve()
        == st.CODE_ROOT / "research" / "python" / "buoh_research" / "start.py"
    )
    assert (st.CODE_ROOT / "research" / "python" / "agenda.json").is_file()


def test_una_busqueda_que_repite_sus_finalistas_retiene_su_version(layout: Layout) -> None:
    """Ya resumida, sigue repitiendo con su versión (PR 5d de ADR-0024 §12): tras un reinicio,
    dentro de su tope, el motor vuelve a ella, y el actualizador no la borra."""
    journal = jn.Journal(1_795_996_800_000, 1_795_996_800_000)
    search = "sha256:" + "8" * 64
    journal.searches[search] = jn.SearchEntry(
        search,
        "1.0.0",
        "R_100",
        "ticks",
        NOW - 1000,
        NOW,
        "completed",
        finished_ms=NOW - 500,
        summary_sha256="0" * 64,
        engine_commit=C0,
        replaying=True,
    )
    assert st.choose_version(C1, (C0, C1), journal, NOW) == C0
    assert st.in_use(C1, journal) == [C0, C1]
    # Pasado su tope ya no retiene su versión, que sigue en uso hasta que termine o se abandone.
    after = NOW - 1000 + 48 * 3_600_000 + 1
    assert st.choose_version(C1, (C0, C1), journal, after) == C1
    assert st.in_use(C1, journal) == [C0, C1]
    # Al terminar la repetición, ya no la retiene.
    done = jn.Journal(journal.first_week_ms, journal.reported_until_ms)
    done.searches[search] = dataclasses.replace(journal.searches[search], replaying=False)
    assert st.choose_version(C1, (C0, C1), done, NOW) == C1
    assert st.in_use(C1, done) == [C1]
