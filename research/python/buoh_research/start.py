"""La orden que arranca el servicio del motor (ADR-0023 §8 y §9; PR 5c de su §14).

`buoh-motor` corre `python -m buoh_research.start --config <archivo>` desde la versión lista más
nueva del actualizador (`<versions_dir>/actual`, `buoh_research.updater`). La orden:

1. lee la configuración (`buoh_research.config`) y comprueba que corre desde una versión instalada:
   su commit es el nombre de su carpeta, en `<versions_dir>/versiones/`, y está entre las listas.
   Fuera de una versión instalada no arranca;
2. elige la versión: la de la búsqueda en curso, o ya resumida y que repite sus finalistas, más
   vieja del registro del disco cuya versión sigue instalada y que no pasó su tope de 48 horas y,
   si no hay ninguna, la actual. Cada búsqueda corre
   entera con una sola versión, también tras un reinicio (ADR-0023 §9). Si la elegida no es la
   suya, se reemplaza por la de esa versión (`execv`), que ya no vuelve a elegir (`--elegida`). Una
   búsqueda en curso de una versión que ya no está, como en un VPS reconstruido, o que no es la
   actual y pasó su tope con el motor parado, no se sigue: sale del registro a los 8 días, y queda
   registrada en la API sin resumen;
3. deja en `<state_dir>/versiones-en-uso.json` su versión y las de las búsquedas en curso o que
   repiten sus finalistas, que el actualizador no quita (`--en-uso`);
4. lee las tres credenciales de la carpeta de `LoadCredentialEncrypted`, que systemd da en
   `CREDENTIALS_DIRECTORY`, y arma sus clientes, cada uno con la suya;
5. arma el ciclo (`buoh_research.cycle`) con la agenda de su versión y las series desde la caché
   (`buoh_research.series.SeriesLoader`), con la carpeta de los encargos de la vista y el commit de
   su versión, que es el de cada encargo (precisión del PR 5b de ADR-0023 §14), y lo corre.

El ciclo sale sin fallo cuando hay otra versión lista y ninguna búsqueda en curso de la suya sigue
dentro de su tope de 48 horas: la orden termina con 0 y systemd la vuelve a arrancar, desde la
nueva. Un fallo termina con 1, sin el mensaje de su error, que puede llevar un servidor o un
endpoint: solo su clase y su código.
"""

import argparse
import os
import sys
import time
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any, Final

from buoh_research import grammar as gr
from buoh_research.agenda import AGENDA_PATH, AgendaError, load_agenda
from buoh_research.config import (
    ConfigError,
    EngineClients,
    EngineConfig,
    EngineCredentials,
    engine_clients,
    load_config,
    load_credentials,
)
from buoh_research.cycle import CycleContext, Engine
from buoh_research.datasets import ObjectCache
from buoh_research.journal import Journal, JournalError, parse_journal
from buoh_research.retry import error_code
from buoh_research.search import MAX_SEARCH_MS
from buoh_research.series import SeriesLoader
from buoh_research.service import SystemClock, engine_environment
from buoh_research.status import SystemProbe
from buoh_research.updater import (
    DOCUMENT_MAX_BYTES,
    RUN_ENVIRONMENT,
    VERSIONS,
    in_use_document,
    installed_versions,
    is_commit,
    last_update,
    read_capped,
    write_atomic,
)

#: La carpeta de la versión que corre: `<versions_dir>/versiones/<commit>`, la raíz de su árbol, de
#: la que este archivo es `research/python/buoh_research/start.py`.
CODE_ROOT: Final = Path(__file__).resolve().parents[3]
IN_USE_FILE: Final = "versiones-en-uso.json"
_JOURNAL_FILE: Final = "registro.json"
_JOURNAL_MAX_BYTES: Final = 4 * 1024 * 1024


def running_commit(config: EngineConfig, code_root: Path) -> str:
    """El commit de la versión que corre, que tiene que ser una de las listas."""
    versions = installed_versions(config.versions_dir)
    try:
        inside = code_root.parent == (config.versions_dir / VERSIONS).resolve()
    except OSError:
        inside = False
    if (
        versions is None
        or not inside
        or not is_commit(code_root.name)
        or code_root.name not in versions[1]
    ):
        raise ConfigError("El motor corre desde una versión lista del actualizador.")
    return code_root.name


def local_journal(state_dir: Path) -> Journal | None:
    """El registro del disco, sin buscarlo en `estado/`; `None` si no hay uno que se pueda usar."""
    data = read_capped(state_dir / _JOURNAL_FILE, _JOURNAL_MAX_BYTES)
    if data is None:
        return None
    try:
        return parse_journal(data)
    except JournalError:
        return None


def _running(journal: Journal | None) -> list[tuple[int, str, str]]:
    """Las búsquedas en curso, o que repiten sus finalistas, con su versión: su inicio, su
    identidad y su commit. Las que repiten las sigue el ciclo como a las en curso
    (`buoh_research.cycle`), y solo su versión las sigue."""
    if journal is None:
        return []
    return sorted(
        (entry.started_ms, entry.search_id, entry.engine_commit)
        for entry in journal.searches.values()
        if (not entry.done or entry.replaying) and entry.engine_commit is not None
    )


def choose_version(
    current: str, installed: Sequence[str], journal: Journal | None, now_ms: int
) -> str:
    """La versión con la que arranca el motor: la de la búsqueda en curso, o que repite sus
    finalistas, más vieja que sigue instalada y dentro de su tope de 48 horas o, si no hay
    ninguna, la actual. Pasado el tope, la
    búsqueda ya no retiene su versión (`buoh_research.cycle`)."""
    for started, _search, commit in _running(journal):
        if commit in installed and now_ms <= started + MAX_SEARCH_MS:
            return commit
    return current


def in_use(commit: str, journal: Journal | None) -> list[str]:
    """La versión que corre y las de las búsquedas en curso o que repiten sus finalistas."""
    return sorted({commit, *(item[2] for item in _running(journal))})


def build_engine(
    config: EngineConfig,
    clients: EngineClients,
    commit: str,
    *,
    agenda_path: Path = AGENDA_PATH,
) -> Engine:
    """El ciclo con sus clientes, la caché, la carpeta de los encargos y el commit de su
    versión."""
    clock = SystemClock()
    versions_dir = config.versions_dir

    def current_version() -> str | None:
        versions = installed_versions(versions_dir)
        return None if versions is None else versions[0]

    context = CycleContext(
        api=clients.api,
        capture=clients.capture,
        objects=ObjectCache(config.cache_dir),
        bucket=clients.research,
        clock=clock,
        sleep=time.sleep,
        state_dir=config.state_dir,
        probe=SystemProbe(config.state_dir),
        environment=engine_environment(),
        responsible=config.account_id,
        view_loader=SeriesLoader(
            cache_root=config.cache_dir,
            jobs_folder=config.jobs_dir,
            version=commit,
            clock=clock,
            sleep=time.sleep,
        ),
        processes=config.processes,
        work_dir=config.work_dir,
        commit=commit,
        jobs_dir=config.jobs_dir,
        current_version=current_version,
        last_update=lambda: last_update(versions_dir),
    )
    return Engine(load_agenda(agenda_path), context)


def _failure(error: BaseException) -> str:
    """Lo que se muestra de un fallo: su clase y su código, nunca su mensaje."""
    code = error_code(error)
    return type(error).__name__ + ("" if code is None else f" ({code})")


def main(
    argv: Sequence[str] | None = None,
    *,
    code_root: Path = CODE_ROOT,
    environ: Mapping[str, str] = os.environ,
    execv: Callable[[str, list[str]], Any] = os.execv,
    chdir: Callable[[Path], Any] = os.chdir,
    make_clients: Callable[[EngineConfig, EngineCredentials], EngineClients] = engine_clients,
    run: Callable[[Engine], None] = Engine.run,
) -> int:
    parser = argparse.ArgumentParser(prog="python -m buoh_research.start")
    parser.add_argument("--config", type=Path, required=True)
    # La pone la orden al pasar a la versión elegida, para que esa no vuelva a elegir.
    parser.add_argument("--elegida", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    try:
        config = load_config(args.config)
        commit = running_commit(config, code_root)
        journal = local_journal(config.state_dir)
        versions = installed_versions(config.versions_dir)
        if not args.elegida and versions is not None:
            chosen = choose_version(versions[0], versions[1], journal, SystemClock().now_ms())
            if chosen != commit:
                directory = config.versions_dir / VERSIONS / chosen
                python = str(directory / RUN_ENVIRONMENT / "bin" / "python")
                chdir(directory / "research" / "python")
                execv(
                    python,
                    [
                        python,
                        "-m",
                        "buoh_research.start",
                        "--config",
                        str(args.config),
                        "--elegida",
                    ],
                )
                return 0
        document = in_use_document(in_use(commit, journal))
        if len(document) > DOCUMENT_MAX_BYTES:
            raise ConfigError("Las versiones en uso pasan de su tope.")
        write_atomic(config.state_dir / IN_USE_FILE, document)
        directory_name = environ.get("CREDENTIALS_DIRECTORY")
        if not directory_name or not directory_name.startswith("/"):
            raise ConfigError("Las credenciales llegan en CREDENTIALS_DIRECTORY, de systemd.")
        credentials = load_credentials(Path(directory_name))
        engine = build_engine(
            config,
            make_clients(config, credentials),
            commit,
            agenda_path=code_root / "research" / "python" / "agenda.json",
        )
        print(
            f"buoh-motor: versión {gr.ENGINE_VERSION}, commit {commit}.",
            file=sys.stderr,
        )
        run(engine)
    except (ConfigError, AgendaError) as error:
        # Sus mensajes no llevan valores de la configuración ni de las credenciales.
        print(f"buoh-motor: {error}", file=sys.stderr)
        return 1
    except Exception as error:
        print(f"buoh-motor: {_failure(error)}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
