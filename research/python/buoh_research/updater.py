"""El actualizador del motor (ADR-0023 §9; ADR-0024 §9; PR 5c de ADR-0023 §14).

El motor se actualiza solo desde `main`. El actualizador corre en el VPS con su propio usuario, sin
ninguna credencial de buoh, y tiene tres órdenes
(`python -m buoh_research.updater <orden> --raiz <raíz>`):

- `revisar`, con red, cada 15 minutos: mira el último commit de `main` y solo sigue si desciende del
  último comprobado por la cadena de primeros padres, si cada commit nuevo de esa cadena es el
  commit de fusión (`merge_commit_sha`) de un PR a `main` que fusionó el propietario (`merged_by`),
  y si todas las comprobaciones de CI del último terminaron con éxito, entre ellas
  `research:python`. Con alguna sin terminar, espera a la vuelta siguiente. Si los commits nuevos
  cambian lo que corre en el VPS (`BUILD_PATHS`), arma esa versión aparte: su árbol, con `git`,
  que comprueba cada objeto por su hash; el entorno del motor, con
  `uv sync --locked --no-build --no-dev`, y otro con su grupo de pruebas; y lo que usa
  `apps/backtest`, con `pnpm install --frozen-lockfile --ignore-scripts`, que no ejecuta el código
  de instalación de ninguna dependencia, y las carpetas `dist/` donde se compila;
- `probar`, sin red (su unidad lleva `PrivateNetwork=yes`): compila `apps/backtest` y pasa sus
  pruebas en otra unidad, con un usuario que solo puede escribir esas carpetas (`COMPILE_UNIT`), y
  pasa las pruebas de `research/python`, también los vectores compartidos, en la CPU del VPS. Si
  pasan, la versión queda lista y `actual` apunta a ella; si no, se borra y el motor sigue con la
  suya;
- `instalar --commit <commit>`, la orden del script del VPS (ADR-0023 §8), con la que el
  propietario instala la primera versión o destraba el actualizador desde un commit que revisó con
  el agente: arma ese commit sin preguntar a GitHub, y después va `probar`.

Un commit que no pasa (`not_first_parent_descendant`, `not_merged_by_owner` o `checks_not_passed`)
deja el actualizador detenido: no vuelve a actualizarse solo hasta `instalar`. Una versión que no se
arma (`build_failed`) o no pasa sus pruebas (`tests_failed`) no se vuelve a intentar hasta otro
commit en `main`, y GitHub sin responder (`github_unavailable`) se vuelve a intentar en la vuelta
siguiente. Recuerda los commits ya comprobados, para no pasar de las 60 peticiones por hora que da
GitHub sin credencial.

En `<raíz>` deja, para el motor, que los lee como datos no confiables:

- `versiones/<commit>/`, cada versión, con el árbol de su commit, el entorno del motor en
  `research/python/.venv` y `apps/backtest` compilado;
- `actual`, el enlace a la versión lista más nueva, de la que arranca `buoh-motor`;
- `instaladas.json`, la versión actual y las listas, en el orden en que se instalaron;
- `ultima-actualizacion.json`, la última comprobación, como `last_update` de
  `ResearchEngineStatus`.

Guarda la actual, las de las búsquedas en curso, que el motor escribe en su archivo de las versiones
en uso (`--en-uso`, `buoh_research.start`), y las dos anteriores (ADR-0023 §9). Sin ese archivo no
quita ninguna.
"""

import argparse
import fcntl
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tarfile
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Final, Literal, Protocol

import urllib3

from buoh_research.contracts import canonical_json
from buoh_research.service import Clock, SystemClock, utc_text

type UpdateResult = Literal["installed", "unchanged", "rejected", "failed"]
type RejectionCode = Literal[
    "checks_not_passed", "not_first_parent_descendant", "not_merged_by_owner"
]

REPOSITORY: Final = "pedroxynox/buoh"
#: Quien fusiona en `main` decide el código del VPS (ADR-0023 §9).
OWNER: Final = "pedroxynox"
BRANCH: Final = "main"
GITHUB_HOST: Final = "api.github.com"
CLONE_URL: Final = f"https://github.com/{REPOSITORY}.git"
#: La comprobación de `research/python` en CI, que tiene que estar entre las del commit.
REQUIRED_CHECK: Final = "research:python"
#: Lo que cambia lo que corre en el VPS: el motor, los vectores y los JSON Schema (ADR-0023 §9),
#: `apps/backtest`, los paquetes que usa y el archivo de bloqueo (ADR-0024 §9), y la configuración
#: de pnpm, Node y TypeScript con la que se instala y se compila.
BUILD_PATHS: Final = (
    "research/python/",
    "test-vectors/",
    "apps/backtest/",
    "packages/contracts/",
    "packages/domain/",
    "packages/strategy-sdk/",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "package.json",
    ".npmrc",
    "tsconfig.base.json",
)
#: `apps/backtest` y los paquetes que usa, para pnpm.
BACKTEST_FILTER: Final = "@buoh/backtest..."
#: La unidad que compila `apps/backtest` de una versión y pasa sus pruebas, sin red y con un
#: usuario que solo puede escribir las carpetas `dist/` de sus paquetes (precisión del PR 5d1 de
#: ADR-0023 §14). La arranca `probar` con `systemctl`, que permite una regla de polkit.
COMPILE_UNIT: Final = "buoh-motor-compilar@{commit}.service"
#: Las carpetas de los paquetes del espacio de trabajo (`pnpm-workspace.yaml`).
_PACKAGE_ROOTS: Final = ("apps", "packages")

VERSIONS: Final = "versiones"
CURRENT: Final = "actual"
INSTALLED_FILE: Final = "instaladas.json"
LAST_UPDATE_FILE: Final = "ultima-actualizacion.json"
_STATE_FILE: Final = "actualizador.json"
_LOCK_FILE: Final = ".bloqueo"
_PYTHON_ROOT: Final = "python"
_CACHE_ROOT: Final = "cache"
_SOURCE_ROOT: Final = "fuente"
#: Los entornos de Python de cada versión: el del motor y el de sus pruebas (ADR-0023 §2 y §9).
RUN_ENVIRONMENT: Final = Path("research/python/.venv")
TEST_ENVIRONMENT: Final = Path("research/python/.venv-pruebas")

INSTALLED_FORMAT: Final = "buoh-research-versions"
IN_USE_FORMAT: Final = "buoh-research-versions-in-use"
_STATE_FORMAT: Final = "buoh-research-updater"
FORMAT_VERSION: Final = 1
DOCUMENT_MAX_BYTES: Final = 64 * 1024
_STATE_MAX_BYTES: Final = 256 * 1024
#: Una respuesta de GitHub, como mucho: una comparación lleva hasta 300 archivos con su diff.
RESPONSE_MAX_BYTES: Final = 16 * 1024 * 1024
#: Las páginas de una comparación y de las comprobaciones, de 100 cada una, como mucho.
MAX_PAGES: Final = 10
#: GitHub da como mucho 300 archivos en una comparación: con esos, arma siempre.
COMPARE_FILES_MAX: Final = 300
#: Los commits comprobados que recuerda.
VERIFIED_MAX: Final = 1000
#: Las versiones anteriores a la actual que guarda (ADR-0023 §9).
PREVIOUS_KEPT: Final = 2
#: Lo que puede tardar cada paso, en segundos.
BUILD_TIMEOUT_S: Final = 1800.0
TEST_TIMEOUT_S: Final = 3600.0

_COMMIT: Final = re.compile(r"[0-9a-f]{40}\Z", re.ASCII)
_UTC: Final = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z\Z", re.ASCII
)
_REJECTIONS: Final[tuple[str, ...]] = (
    "checks_not_passed",
    "not_first_parent_descendant",
    "not_merged_by_owner",
)
_FAILURES: Final[tuple[str, ...]] = ("build_failed", "github_unavailable", "tests_failed")
#: Los códigos que lleva cada resultado: ninguno, o uno de su clase (`RESEARCH_UPDATE_CODES`).
_RESULT_CODES: Final[Mapping[str, tuple[str, ...] | None]] = {
    "installed": None,
    "unchanged": None,
    "rejected": _REJECTIONS,
    "failed": _FAILURES,
}


def is_commit(value: object) -> bool:
    return isinstance(value, str) and _COMMIT.match(value) is not None


class UpdaterError(Exception):
    """El actualizador no puede seguir: no hay versión instalada o su estado no es el suyo."""


# -- GitHub


class GitHubUnavailableError(Exception):
    """GitHub no dio una respuesta que se pueda usar (`github_unavailable`)."""


class GitHubTransport(Protocol):
    def get(self, path: str) -> tuple[int, bytes]:
        """El estado y el cuerpo de `GET <path>` en la API de GitHub; `GitHubUnavailableError` si
        no hay respuesta."""
        ...


class UrllibGitHub:
    """`GET` a la API de GitHub, por HTTPS con TLS verificado, sin credencial, sin redirecciones
    ni reintentos y solo en las rutas del repositorio."""

    def __init__(self, *, connect_timeout: float = 10.0, read_timeout: float = 60.0) -> None:
        self._pool: Final = urllib3.HTTPSConnectionPool(
            GITHUB_HOST,
            port=443,
            retries=False,
            timeout=urllib3.Timeout(connect=connect_timeout, read=read_timeout),
            maxsize=1,
        )

    def get(self, path: str) -> tuple[int, bytes]:
        route = path.split("?", 1)[0]
        if (
            not path.startswith(f"/repos/{REPOSITORY}/")
            or "#" in path
            or "%" in path
            or any(segment in {".", ".."} for segment in route.split("/"))
        ):
            raise ValueError("Solo las rutas del repositorio.")
        try:
            response = self._pool.urlopen(
                "GET",
                path,
                headers={
                    "Accept": "application/vnd.github+json",
                    "User-Agent": "buoh-motor-actualizar",
                    "X-GitHub-Api-Version": "2022-11-28",
                },
                redirect=False,
                retries=False,
                assert_same_host=True,
                preload_content=False,
            )
            try:
                data = response.read(RESPONSE_MAX_BYTES + 1)
            except BaseException:
                response.close()
                raise
            if len(data) > RESPONSE_MAX_BYTES:
                response.close()
                raise GitHubUnavailableError
            response.release_conn()
        except urllib3.exceptions.HTTPError, OSError:
            raise GitHubUnavailableError from None
        return int(response.status), data


def _field(document: Any, *path: str | int) -> Any:
    """El valor de `path` en `document`; `GitHubUnavailableError` si no tiene esa forma."""
    value = document
    for key in path:
        if isinstance(key, int):
            if not isinstance(value, list) or not 0 <= key < len(value):
                raise GitHubUnavailableError
        elif not isinstance(value, dict) or key not in value:
            raise GitHubUnavailableError
        value = value[key]
    return value


def _commit_field(document: Any, *path: str | int) -> str:
    value = _field(document, *path)
    if not is_commit(value):
        raise GitHubUnavailableError
    return str(value)


def _count(value: Any) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or value < 0:
        raise GitHubUnavailableError
    return value


class GitHub:
    """Lo que el actualizador pregunta a GitHub, con la forma de cada respuesta comprobada."""

    def __init__(self, transport: GitHubTransport) -> None:
        self._transport: Final = transport
        self._base: Final = f"/repos/{REPOSITORY}"

    def _get(self, path: str) -> Any:
        status, data = self._transport.get(self._base + path)
        if status != 200:
            raise GitHubUnavailableError
        try:
            return json.loads(data)
        except ValueError:
            raise GitHubUnavailableError from None

    def head(self) -> str:
        """El último commit de `main`."""
        return _commit_field(self._get(f"/branches/{BRANCH}"), "commit", "sha")

    def compare(self, base: str, head: str, page: int) -> Any:
        return self._get(f"/compare/{base}...{head}?per_page=100&page={page}")

    def merged_by_owner(self, commit: str) -> bool:
        """Si `commit` es el commit de fusión de un PR a `main` que fusionó el propietario."""
        pulls = self._get(f"/commits/{commit}/pulls")
        if not isinstance(pulls, list):
            raise GitHubUnavailableError
        for item in pulls:
            if not isinstance(item, dict) or item.get("merge_commit_sha") != commit:
                continue
            number = _count(_field(item, "number"))
            pull = self._get(f"/pulls/{number}")
            merged_by = pull.get("merged_by") if isinstance(pull, dict) else None
            base = pull.get("base") if isinstance(pull, dict) else None
            repository = base.get("repo") if isinstance(base, dict) else None
            if (
                isinstance(pull, dict)
                and pull.get("merged") is True
                and pull.get("merge_commit_sha") == commit
                and isinstance(merged_by, dict)
                and merged_by.get("login") == OWNER
                and isinstance(base, dict)
                and base.get("ref") == BRANCH
                and isinstance(repository, dict)
                and repository.get("full_name") == REPOSITORY
            ):
                return True
        return False

    def checks(self, commit: str) -> tuple[tuple[str, str, str | None], ...]:
        """Las comprobaciones de CI de `commit`: su nombre, su estado y su conclusión."""
        runs: list[tuple[str, str, str | None]] = []
        total = 0
        for page in range(1, MAX_PAGES + 1):
            document = self._get(f"/commits/{commit}/check-runs?per_page=100&page={page}")
            total = _count(_field(document, "total_count"))
            items = _field(document, "check_runs")
            if not isinstance(items, list):
                raise GitHubUnavailableError
            for item in items:
                name, status = _field(item, "name"), _field(item, "status")
                conclusion = _field(item, "conclusion")
                if (
                    not isinstance(name, str)
                    or not isinstance(status, str)
                    or not (conclusion is None or isinstance(conclusion, str))
                ):
                    raise GitHubUnavailableError
                runs.append((name, status, conclusion))
            if len(runs) >= total or not items:
                break
        if len(runs) != total:
            raise GitHubUnavailableError
        return tuple(runs)


@dataclass(frozen=True, slots=True)
class Accepted:
    """`main` se puede seguir: sus commits nuevos, comprobados, y si cambian lo del VPS."""

    chain: tuple[str, ...]
    build: bool


@dataclass(frozen=True, slots=True)
class Rejected:
    code: RejectionCode


@dataclass(frozen=True, slots=True)
class Waiting:
    """Las comprobaciones de CI del último commit no terminaron: sus commits nuevos ya están
    comprobados, y no se vuelven a preguntar."""

    chain: tuple[str, ...]


type Verdict = Accepted | Rejected | Waiting


def _relevant(name: str) -> bool:
    return any(
        name.startswith(path) if path.endswith("/") else name == path for path in BUILD_PATHS
    )


def verify(github: GitHub, base: str, head: str, verified: frozenset[str]) -> Verdict:
    """Si `head` se puede seguir después de `base` (ADR-0023 §9). `verified` son los commits ya
    comprobados como fusiones del propietario, que no vuelve a preguntar."""
    parents: dict[str, str | None] = {}
    files: set[str] = set()
    every_file = False
    total = 0
    for page in range(1, MAX_PAGES + 1):
        document = github.compare(base, head, page)
        if _field(document, "status") != "ahead":
            # `behind`, `diverged` o `identical`: un `main` reescrito no desciende de lo comprobado.
            return Rejected("not_first_parent_descendant")
        total = _count(_field(document, "total_commits"))
        commits = _field(document, "commits")
        changed = document.get("files", [])
        if not isinstance(commits, list) or not isinstance(changed, list):
            raise GitHubUnavailableError
        for item in commits:
            listed = _field(item, "parents")
            if not isinstance(listed, list):
                raise GitHubUnavailableError
            parents[_commit_field(item, "sha")] = (
                _commit_field(listed, 0, "sha") if listed else None
            )
        every_file = every_file or len(changed) >= COMPARE_FILES_MAX
        for item in changed:
            for key in ("filename", "previous_filename"):
                value = item.get(key) if isinstance(item, dict) else None
                if isinstance(value, str):
                    files.add(value)
        if len(parents) >= total or not commits:
            break
    if len(parents) != total:
        raise GitHubUnavailableError
    # La cadena de primeros padres, de `head` a `base`.
    chain: list[str] = []
    current: str | None = head
    while current != base:
        if current is None or current not in parents or len(chain) > len(parents):
            return Rejected("not_first_parent_descendant")
        chain.append(current)
        current = parents[current]
    chain.reverse()
    for commit in chain:
        if commit not in verified and not github.merged_by_owner(commit):
            return Rejected("not_merged_by_owner")
    runs = github.checks(head)
    names = {name for name, _status, _conclusion in runs}
    if REQUIRED_CHECK not in names or any(status != "completed" for _n, status, _c in runs):
        return Waiting(tuple(chain))
    if any(conclusion != "success" for _n, _s, conclusion in runs):
        return Rejected("checks_not_passed")
    return Accepted(tuple(chain), every_file or any(_relevant(name) for name in files))


# -- Lo que corre fuera del actualizador: git, uv y pnpm


class Runner(Protocol):
    def run(
        self, args: Sequence[str], *, cwd: Path, env: Mapping[str, str], timeout_s: float
    ) -> bool:
        """Corre `args` y dice si terminó con 0 dentro de su plazo."""
        ...


class SubprocessRunner:
    """Cada orden, sin entrada y con su salida en la de la unidad, que va al registro de
    systemd."""

    def run(
        self, args: Sequence[str], *, cwd: Path, env: Mapping[str, str], timeout_s: float
    ) -> bool:
        try:
            completed = subprocess.run(
                list(args),
                cwd=cwd,
                env=dict(env),
                stdin=subprocess.DEVNULL,
                timeout=timeout_s,
                check=False,
            )
        except OSError, subprocess.TimeoutExpired:
            return False
        return completed.returncode == 0


# -- Los archivos


def read_capped(path: Path, max_bytes: int) -> bytes | None:
    """Los bytes de un archivo normal, sin seguir un enlace, hasta `max_bytes`; `None` si no está,
    no es un archivo normal o pasa del tope."""
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    with os.fdopen(descriptor, "rb") as file:
        if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
            return None
        data = file.read(max_bytes + 1)
    return data if len(data) <= max_bytes else None


def canonical_document(data: bytes | None) -> Any:
    """El documento de `data` si es su JCS; si no, `None`."""
    if data is None:
        return None
    try:
        value = json.loads(data.decode("utf-8"))
        return value if canonical_json(value) == data else None
    except UnicodeDecodeError, ValueError, TypeError, OverflowError:
        return None


def write_atomic(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(f"{path.name}.parcial")
    try:
        partial.write_bytes(data)
        os.replace(partial, path)
    finally:
        partial.unlink(missing_ok=True)


def _commit_list(value: Any) -> tuple[str, ...] | None:
    if (
        not isinstance(value, list)
        or not all(is_commit(item) for item in value)
        or len(set(value)) != len(value)
    ):
        return None
    return tuple(value)


def installed_versions(root: Path) -> tuple[str, tuple[str, ...]] | None:
    """La versión actual y las listas, de `instaladas.json`; `None` si no está o no tiene su
    forma."""
    document = canonical_document(read_capped(root / INSTALLED_FILE, DOCUMENT_MAX_BYTES))
    if (
        not isinstance(document, dict)
        or set(document) != {"current", "format", "format_version", "installed"}
        or document["format"] != INSTALLED_FORMAT
        or document["format_version"] != FORMAT_VERSION
    ):
        return None
    installed = _commit_list(document["installed"])
    if not installed or installed[-1] != document["current"]:
        return None
    return document["current"], installed


def last_update(root: Path) -> dict[str, Any] | None:
    """La última comprobación del actualizador, como `last_update` de `ResearchEngineStatus`;
    `None` si no hay una o no cumple sus reglas. La comprueba entera: la escribe otro usuario."""
    document = canonical_document(read_capped(root / LAST_UPDATE_FILE, DOCUMENT_MAX_BYTES))
    if not isinstance(document, dict) or set(document) != {
        "checked_at_utc",
        "code",
        "commit",
        "result",
    }:
        return None
    result, code, commit = document["result"], document["code"], document["commit"]
    checked = document["checked_at_utc"]
    if not isinstance(checked, str) or _UTC.match(checked) is None:
        return None
    if not isinstance(result, str) or result not in _RESULT_CODES:
        return None
    codes = _RESULT_CODES[result]
    if (code is None) != (codes is None) or (codes is not None and code not in codes):
        return None
    if (result == "installed") != (commit is not None) or (
        commit is not None and not is_commit(commit)
    ):
        return None
    return dict(document)


def in_use_document(versions: Sequence[str]) -> bytes:
    """El JCS del archivo de las versiones en uso, que escribe el motor."""
    return canonical_json(
        {
            "format": IN_USE_FORMAT,
            "format_version": FORMAT_VERSION,
            "versions": sorted(set(versions)),
        }
    )


def in_use_versions(path: Path | None) -> frozenset[str] | None:
    """Las versiones en uso que escribe el motor; `None` si no hay archivo o no tiene su forma, y
    entonces no se quita ninguna versión: podría estar en uso."""
    if path is None:
        return None
    document = canonical_document(read_capped(path, DOCUMENT_MAX_BYTES))
    if (
        not isinstance(document, dict)
        or set(document) != {"format", "format_version", "versions"}
        or document["format"] != IN_USE_FORMAT
        or document["format_version"] != FORMAT_VERSION
    ):
        return None
    versions = _commit_list(document["versions"])
    return None if versions is None else frozenset(versions)


# -- El estado del actualizador


@dataclass(frozen=True, slots=True)
class Mark:
    """Un commit, con el código de lo que le pasó."""

    commit: str
    code: str


@dataclass(frozen=True, slots=True)
class UpdaterState:
    """Lo que el actualizador recuerda entre vueltas.

    `checked` es el último commit de `main` comprobado, del que tiene que descender el siguiente;
    `current` e `installed`, la versión actual y las listas; `pending`, si desde la actual hay
    cambios de lo que corre en el VPS sin instalar; `built`, la versión armada que espera sus
    pruebas; `blocked`, el commit rechazado tras el que no vuelve a actualizarse solo; `failed`, el
    que no se armó o no pasó sus pruebas; y `verified`, los commits ya comprobados."""

    checked: str
    current: str | None = None
    installed: tuple[str, ...] = ()
    pending: bool = False
    built: str | None = None
    blocked: Mark | None = None
    failed: Mark | None = None
    verified: tuple[str, ...] = ()


_STATE_KEYS: Final = frozenset(
    {
        "blocked",
        "built",
        "checked",
        "current",
        "failed",
        "format",
        "format_version",
        "installed",
        "pending",
        "verified",
    }
)


def _invalid_state() -> UpdaterError:
    return UpdaterError("El estado del actualizador no es el suyo.")


def _parse_mark(value: Any, codes: tuple[str, ...]) -> Mark | None:
    if value is None:
        return None
    if (
        not isinstance(value, dict)
        or set(value) != {"code", "commit"}
        or not is_commit(value["commit"])
        or value["code"] not in codes
    ):
        raise _invalid_state()
    return Mark(value["commit"], value["code"])


def _optional_commit(value: Any) -> str | None:
    if value is None:
        return None
    if not is_commit(value):
        raise _invalid_state()
    return str(value)


def _required_list(value: Any) -> tuple[str, ...]:
    commits = _commit_list(value)
    if commits is None:
        raise _invalid_state()
    return commits


def _mark_document(mark: Mark | None) -> Any:
    return None if mark is None else {"code": mark.code, "commit": mark.commit}


class Updater:
    """El actualizador, con su raíz, GitHub, los procesos, el reloj y el entorno de sus
    órdenes."""

    def __init__(
        self,
        root: Path,
        *,
        github: GitHub,
        runner: Runner,
        clock: Clock,
        environment: Mapping[str, str],
    ) -> None:
        self.root: Final = root
        self.github: Final = github
        self.runner: Final = runner
        self.clock: Final = clock
        self.environment: Final = dict(environment)

    # -- El estado y lo que lee el motor

    def load(self) -> UpdaterState | None:
        """El estado guardado; `None` si no hay ninguno, y `UpdaterError` si no es el suyo."""
        path = self.root / _STATE_FILE
        if not path.exists() and not path.is_symlink():
            return None
        document = canonical_document(read_capped(path, _STATE_MAX_BYTES))
        if (
            not isinstance(document, dict)
            or set(document) != _STATE_KEYS
            or document["format"] != _STATE_FORMAT
            or document["format_version"] != FORMAT_VERSION
            or not is_commit(document["checked"])
            or not isinstance(document["pending"], bool)
        ):
            raise _invalid_state()
        return UpdaterState(
            checked=document["checked"],
            current=_optional_commit(document["current"]),
            installed=_required_list(document["installed"]),
            pending=document["pending"],
            built=_optional_commit(document["built"]),
            blocked=_parse_mark(document["blocked"], _REJECTIONS),
            failed=_parse_mark(document["failed"], ("build_failed", "tests_failed")),
            verified=_required_list(document["verified"]),
        )

    def save(self, state: UpdaterState) -> None:
        document = {
            "blocked": _mark_document(state.blocked),
            "built": state.built,
            "checked": state.checked,
            "current": state.current,
            "failed": _mark_document(state.failed),
            "format": _STATE_FORMAT,
            "format_version": FORMAT_VERSION,
            "installed": list(state.installed),
            "pending": state.pending,
            "verified": list(state.verified[-VERIFIED_MAX:]),
        }
        write_atomic(self.root / _STATE_FILE, canonical_json(document))

    def report(
        self, result: UpdateResult, *, commit: str | None = None, code: str | None = None
    ) -> None:
        """La última comprobación, para el estado del motor (ADR-0023 §10)."""
        document = {
            "checked_at_utc": utc_text(self.clock.now_ms()),
            "code": code,
            "commit": commit,
            "result": result,
        }
        write_atomic(self.root / LAST_UPDATE_FILE, canonical_json(document))

    def _publish(self, current: str, installed: tuple[str, ...]) -> None:
        """`instaladas.json` y el enlace `actual`, que cambia de una vez."""
        write_atomic(
            self.root / INSTALLED_FILE,
            canonical_json(
                {
                    "current": current,
                    "format": INSTALLED_FORMAT,
                    "format_version": FORMAT_VERSION,
                    "installed": list(installed),
                }
            ),
        )
        partial = self.root / f"{CURRENT}.parcial"
        partial.unlink(missing_ok=True)
        partial.symlink_to(Path(VERSIONS) / current)
        os.replace(partial, self.root / CURRENT)

    # -- Armar, probar y quitar

    def version_dir(self, commit: str) -> Path:
        return self.root / VERSIONS / commit

    def _env(self, **overrides: str) -> dict[str, str]:
        return {**self.environment, **overrides}

    def _uv_env(self, directory: Path, environment: Path) -> dict[str, str]:
        """uv con su Python, el de `.python-version`, y su caché en la raíz. Sin `UV_NO_CONFIG`,
        que haría ignorar `[tool.uv]` de `pyproject.toml`, con `exclude-newer` y la versión de uv,
        y sin un entorno virtual heredado."""
        env = self._env(
            UV_PROJECT_ENVIRONMENT=str(directory / environment),
            UV_PYTHON_INSTALL_DIR=str(self.root / _PYTHON_ROOT),
            UV_CACHE_DIR=str(self.root / _CACHE_ROOT / "uv"),
            UV_PYTHON_PREFERENCE="only-managed",
        )
        env.pop("VIRTUAL_ENV", None)
        return env

    def _fetch(self, commit: str, directory: Path) -> bool:
        """El árbol de `commit` en `directory`, con `git`, que comprueba cada objeto por su hash,
        en un repositorio de una sola vez."""
        source = self.root / _SOURCE_ROOT
        shutil.rmtree(source, ignore_errors=True)
        source.mkdir(parents=True)
        repository = source / "repositorio.git"
        archive = source / "arbol.tar"
        env = self._env(
            GIT_TERMINAL_PROMPT="0", GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull
        )
        git = ("git", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always")
        steps: tuple[tuple[str, ...], ...] = (
            (*git, "init", "--bare", "--quiet", str(repository)),
            (
                *git,
                "-C",
                str(repository),
                "fetch",
                "--quiet",
                "--no-tags",
                "--depth=1",
                CLONE_URL,
                commit,
            ),
            (
                *git,
                "-C",
                str(repository),
                "archive",
                "--format=tar",
                f"--output={archive}",
                f"{commit}^{{commit}}",
            ),
        )
        try:
            for step in steps:
                if not self.runner.run(step, cwd=source, env=env, timeout_s=BUILD_TIMEOUT_S):
                    return False
            try:
                with tarfile.open(archive, "r:") as tar:
                    tar.extractall(directory, filter="data")
            except tarfile.TarError, OSError:
                return False
            return True
        finally:
            shutil.rmtree(source, ignore_errors=True)

    def build(self, commit: str) -> bool:
        """Arma la versión de `commit` en su carpeta, aparte de las listas. Dice si la armó; si
        no, borra lo armado. No rearma una lista que tiene su carpeta; sin ella, sí."""
        published = installed_versions(self.root)
        directory = self.version_dir(commit)
        if published is not None and commit in published[1] and directory.exists():
            raise UpdaterError("Esa versión ya está lista.")
        shutil.rmtree(directory, ignore_errors=True)
        directory.mkdir(parents=True)
        python = directory / "research" / "python"
        store = self.root / _CACHE_ROOT / "pnpm"
        ok = (
            self._fetch(commit, directory)
            and python.is_dir()
            and self.runner.run(
                ("uv", "sync", "--locked", "--no-build", "--no-dev"),
                cwd=python,
                env=self._uv_env(directory, RUN_ENVIRONMENT),
                timeout_s=BUILD_TIMEOUT_S,
            )
            and self.runner.run(
                ("uv", "sync", "--locked", "--no-build", "--no-dev", "--group", "test"),
                cwd=python,
                env=self._uv_env(directory, TEST_ENVIRONMENT),
                timeout_s=BUILD_TIMEOUT_S,
            )
            and self.runner.run(
                (
                    "pnpm",
                    "install",
                    "--frozen-lockfile",
                    "--ignore-scripts",
                    f"--filter={BACKTEST_FILTER}",
                    f"--store-dir={store}",
                ),
                cwd=directory,
                env=self._env(),
                timeout_s=BUILD_TIMEOUT_S,
            )
            and self._compile_dirs(directory)
        )
        if not ok:
            shutil.rmtree(directory, ignore_errors=True)
        return ok

    def _compile_dirs(self, directory: Path) -> bool:
        """La carpeta `dist/` de cada paquete del espacio de trabajo, del grupo de `versiones/` y
        con permiso de escritura para él: es lo único de la versión que puede escribir el usuario
        de `COMPILE_UNIT`, que ejecuta TypeScript, Vitest y el resto de las dependencias de
        `apps/backtest`. Así una comprometida no puede cambiar el código que corre `buoh-motor`
        con sus credenciales (precisión del PR 5c de ADR-0023 §14). Dice si las dejó."""
        try:
            group = (self.root / VERSIONS).stat().st_gid
            for base in _PACKAGE_ROOTS:
                parent = directory / base
                if parent.is_symlink() or not parent.is_dir():
                    continue
                for package in sorted(parent.iterdir()):
                    if package.is_symlink() or not (package / "package.json").is_file():
                        continue
                    dist = package / "dist"
                    # Una carpeta nueva: el árbol de un commit no trae `dist/` (`.gitignore`).
                    dist.mkdir()
                    os.chown(dist, -1, group, follow_symlinks=False)
                    # Sin el bit setgid, que su unidad no deja poner (`RestrictSUIDSGID=`): lo
                    # que escribe el usuario que compila ya lleva su grupo.
                    dist.chmod(0o775)
        except OSError:
            return False
        return True

    def test(self, commit: str) -> bool:
        """Las pruebas de la versión: la compilación y las pruebas de `apps/backtest`, en su
        unidad (`COMPILE_UNIT`), y las de `research/python`, con los vectores compartidos, en el
        entorno de sus pruebas."""
        directory = self.version_dir(commit)
        return self.runner.run(
            ("systemctl", "start", COMPILE_UNIT.format(commit=commit)),
            cwd=directory,
            env=self._env(),
            timeout_s=TEST_TIMEOUT_S,
        ) and self.runner.run(
            (str(directory / TEST_ENVIRONMENT / "bin" / "python"), "-m", "pytest", "-q"),
            cwd=directory / "research" / "python",
            env=self._env(PYTHONDONTWRITEBYTECODE="1"),
            timeout_s=TEST_TIMEOUT_S,
        )

    def prune(self, state: UpdaterState, in_use: frozenset[str] | None) -> UpdaterState:
        """Quita las versiones que no son la actual, una en uso ni una de las dos anteriores, y
        las carpetas que no son de ninguna versión, como la de un armado cortado. Sin las
        versiones en uso no quita ninguna."""
        current = state.current
        if current is None or in_use is None:
            return state
        previous = [commit for commit in state.installed if commit != current]
        keep = {current, *previous[-PREVIOUS_KEPT:], *in_use}
        installed = tuple(commit for commit in state.installed if commit in keep)
        allowed = {*installed, *(() if state.built is None else (state.built,))}
        state = replace(state, installed=installed)
        # Primero lo que lee el motor, para que no nombre una versión ya borrada.
        self._publish(current, installed)
        self.save(state)
        versions = self.root / VERSIONS
        for entry in versions.iterdir() if versions.is_dir() else ():
            if entry.name in allowed:
                continue
            if entry.is_dir() and not entry.is_symlink():
                shutil.rmtree(entry, ignore_errors=True)
            else:
                entry.unlink(missing_ok=True)
        return state

    def _reinstate(self, state: UpdaterState, commit: str) -> bool:
        """Si `commit` ya está armada y probada, vuelve a ser la actual, sin rearmarla: rearmarla
        dejaría sin carpeta al motor que corre desde ella. Dice si lo hizo."""
        if commit not in state.installed or not self.version_dir(commit).is_dir():
            return False
        installed = (*(item for item in state.installed if item != commit), commit)
        state = replace(state, current=commit, installed=installed, pending=False, failed=None)
        self._publish(commit, installed)
        self.save(state)
        self.report("installed", commit=commit)
        return True

    # -- Las órdenes

    def check(self) -> None:
        """`revisar`: comprueba `main` y, si cambió lo que corre en el VPS, arma la versión
        nueva."""
        state = self.load()
        if state is None:
            raise UpdaterError("No hay ninguna versión: va primero `instalar`.")
        if state.blocked is not None:
            self.report("rejected", code=state.blocked.code)
            return
        if state.built is not None:
            # Una versión armada espera sus pruebas.
            return
        try:
            head = self.github.head()
            if head != state.checked:
                verdict = verify(self.github, state.checked, head, frozenset(state.verified))
                if (
                    isinstance(verdict, Rejected)
                    and verdict.code == "checks_not_passed"
                    and self.github.head() != head
                ):
                    # Otra fusión entre medias: CI cancela la ejecución pendiente de `main`, y la
                    # vuelta siguiente comprueba la nueva.
                    self.report("unchanged")
                    return
                if isinstance(verdict, Rejected):
                    self.save(replace(state, blocked=Mark(head, verdict.code)))
                    self.report("rejected", code=verdict.code)
                    return
                remembered = tuple(item for item in state.verified if item not in verdict.chain)
                verified = (remembered + verdict.chain)[-VERIFIED_MAX:]
                if isinstance(verdict, Waiting):
                    self.save(replace(state, verified=verified))
                    self.report("unchanged")
                    return
                state = replace(
                    state,
                    checked=head,
                    pending=state.pending or verdict.build,
                    verified=verified,
                )
                self.save(state)
        except GitHubUnavailableError:
            self.report("failed", code="github_unavailable")
            return
        if not state.pending:
            self.report("unchanged")
            return
        if state.failed is not None and state.failed.commit == state.checked:
            self.report("failed", code=state.failed.code)
            return
        if self._reinstate(state, state.checked):
            # `main` está en una versión ya lista, como después de volver con `instalar` a una
            # anterior: vuelve a ser la actual.
            return
        if self.build(state.checked):
            self.save(replace(state, built=state.checked, failed=None))
        else:
            self.save(replace(state, failed=Mark(state.checked, "build_failed")))
            self.report("failed", code="build_failed")

    def run_tests(self, in_use: frozenset[str] | None) -> None:
        """`probar`: pasa las pruebas de la versión armada y, si pasan, la deja como actual."""
        state = self.load()
        if state is None or state.built is None:
            return
        commit = state.built
        if not self.test(commit):
            shutil.rmtree(self.version_dir(commit), ignore_errors=True)
            self.save(replace(state, built=None, failed=Mark(commit, "tests_failed")))
            self.report("failed", code="tests_failed")
            return
        installed = (*(item for item in state.installed if item != commit), commit)
        state = replace(
            state,
            current=commit,
            installed=installed,
            built=None,
            failed=None,
            pending=state.checked != commit,
        )
        self._publish(commit, installed)
        self.save(state)
        self.report("installed", commit=commit)
        self.prune(state, in_use)

    def install(self, commit: str) -> bool:
        """`instalar`: arma `commit` sin preguntar a GitHub, lo toma como el último comprobado y
        quita la detención. Una versión ya lista vuelve a ser la actual, sin rearmarla. Dice si la
        armó o la volvió a hacer la actual; si la armó, después va `probar`."""
        if not is_commit(commit):
            raise UpdaterError("El commit son 40 cifras hexadecimales.")
        try:
            loaded = self.load()
        except UpdaterError:
            # Un estado ilegible no impide destrabar: empieza otro, con las versiones listas.
            loaded = None
        if loaded is None:
            published = installed_versions(self.root)
            loaded = UpdaterState(
                checked=commit,
                current=None if published is None else published[0],
                installed=() if published is None else published[1],
            )
        state = replace(loaded, checked=commit, blocked=None, failed=None, built=None, pending=True)
        if self._reinstate(state, commit):
            return True
        if self.build(commit):
            self.save(replace(state, built=commit))
            return True
        self.save(replace(state, failed=Mark(commit, "build_failed")))
        self.report("failed", code="build_failed")
        return False


@contextmanager
def _locked(root: Path) -> Iterator[bool]:
    """Una orden a la vez: `revisar` no corre mientras `probar` pasa las pruebas."""
    root.mkdir(parents=True, exist_ok=True)
    with (root / _LOCK_FILE).open("a") as file:
        try:
            fcntl.flock(file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield False
            return
        try:
            yield True
        finally:
            fcntl.flock(file.fileno(), fcntl.LOCK_UN)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m buoh_research.updater")
    parser.add_argument("order", choices=("revisar", "probar", "instalar"))
    parser.add_argument("--raiz", type=Path, required=True)
    parser.add_argument("--commit")
    parser.add_argument("--en-uso", type=Path)
    args = parser.parse_args(argv)
    root: Path = args.raiz
    if not root.is_absolute():
        parser.error("--raiz es una ruta absoluta.")
    if args.order == "instalar" and args.commit is None:
        parser.error("instalar pide --commit.")
    updater = Updater(
        root,
        github=GitHub(UrllibGitHub()),
        runner=SubprocessRunner(),
        clock=SystemClock(),
        environment=os.environ,
    )
    with _locked(root) as acquired:
        if not acquired:
            # `revisar` y `probar` vuelven en la vuelta siguiente; `instalar` lo dice.
            if args.order == "instalar":
                print("buoh-motor-actualizar: otra orden está corriendo.", file=sys.stderr)
                return 1
            return 0
        try:
            if args.order == "revisar":
                updater.check()
            elif args.order == "probar":
                updater.run_tests(in_use_versions(args.en_uso))
            elif not updater.install(args.commit):
                return 1
        except UpdaterError as error:
            print(f"buoh-motor-actualizar: {error}", file=sys.stderr)
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
