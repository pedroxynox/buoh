#!/usr/bin/python3
"""El actualizador del VPS de producción (ADR-0028 §4, §10 y §11; PR 2 de su §15).

Lo arranca systemd como `buoh-actualizador`, con su propia unidad (`buoh-actualizar@.service`):

- `revisar`, cada 15 minutos (`buoh-actualizar.timer`): mira el último commit de `main` y solo sigue
  si desciende del último comprobado por la cadena de primeros padres, si cada commit nuevo de esa
  cadena es el commit de fusión de un PR a `main` que fusionó el propietario y si todas las
  comprobaciones de CI del último terminaron con éxito, entre ellas `REQUIRED_CHECKS`, como
  `autoDeployTrigger: checksPass` en Render. La primera vez, sin estado, comprueba solo el último.
  Con alguna comprobación sin terminar, espera a la vuelta siguiente. Es la comprobación del
  actualizador del motor (`research/python/buoh_research/updater.py`, ADR-0023 §9), con la
  biblioteca estándar de Python, la única que tiene este VPS.
- `<commit>`, la orden con la que el agente o el propietario destraban el actualizador desde un
  commit que revisaron (runbook de producción en el VPS, «El actualizador»): instala ese commit sin
  preguntar a GitHub y lo toma como el último comprobado.

Si los commits nuevos cambian lo que corre un servicio (`SERVICES`, los `buildFilter` que tenía
`render-datos.yaml` hasta el día 8 de la mudanza), arma la versión en `versiones/<commit>/`: su
árbol, con `git`, que comprueba cada objeto por su hash; sus dependencias, con `pnpm install
--frozen-lockfile`, y su compilación, con los filtros de Render. Después cambia de una vez el enlace
`actual`, del que arrancan las unidades, y despliega lo que cambió de lo que está corriendo:

- la captura sin corte (§4): la otra instancia de `buoh-ingesta@` arranca y espera el bloqueo de su
  fuente; si sigue en marcha después de `OBSERVE_S`, la vieja recibe `SIGTERM`, y si no, se para la
  nueva y la vieja sigue (ADR-0018 §5);
- el motor de señales, desde el PR 4 de ADR-0026 §13, igual: la otra instancia de `buoh-senales@`
  arranca y espera el bloqueo `buoh:senales` (ADR-0026 §5);
- la API, que se reinicia; si no sigue en marcha, vuelve a la versión anterior;
- las operaciones no se reinician: su ejecución siguiente arranca de `actual`.

Antes de la mudanza no hay nada en marcha, así que solo deja la versión lista.

Un commit que no pasa (`not_first_parent_descendant`, `not_merged_by_owner` o `checks_not_passed`)
deja el actualizador detenido hasta la orden `<commit>`. Una versión que no se arma
(`build_failed`) o no se despliega (`deploy_failed`) no se vuelve a intentar hasta otro commit en
`main`; GitHub sin responder (`github_unavailable`) se vuelve a intentar en la vuelta siguiente.
Cada vuelta manda su señal a la vigilancia «actualizador» (§10): bien, o fallo con su código. Con
GitHub sin responder no manda ninguna, y si eso dura una hora, avisa la vigilancia.

Guarda la versión actual, las dos anteriores y las que siguen corriendo: para saber de cuál
arrancó cada unidad en marcha, como la captura tras el reinicio de los sábados, guarda cuándo cambió
`actual` a cada versión y lo compara con la hora a la que arrancó la unidad. Si no puede saberlo,
no quita ninguna. Sin estado, o con uno que no es el suyo, parte de la versión de `actual` y de las
carpetas de `versiones/`.
"""

from __future__ import annotations

import fcntl
import json
import os
import re
import shutil
import ssl
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Protocol

REPOSITORY = "pedroxynox/buoh"
#: Quien fusiona en `main` decide el código de producción (ADR-0028 §11).
OWNER = "pedroxynox"
BRANCH = "main"
GITHUB_API = "https://api.github.com"
CLONE_URL = f"https://github.com/{REPOSITORY}.git"
#: Las comprobaciones de CI que tienen que estar entre las del commit (`.github/workflows/`).
REQUIRED_CHECKS = ("verify:pr", "test:integration")
ROOT = Path("/var/lib/buoh-produccion")

#: Lo que vuelve a armar y desplegar cada servicio: el `buildFilter` que tenía en
#: `render-datos.yaml` hasta el día 8 de la mudanza, sin `render-datos.yaml`, que era de Render, y el
#: del motor de señales, que nunca estuvo en Render (PR 4 de ADR-0026 §13): su app, las apps y los
#: paquetes de los que depende y la raíz. Las operaciones aplican también las migraciones de
#: `buoh_senales`, que son archivos del motor. Las rutas que acaban en `/` son carpetas.
_ROOT_FILES = (
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ".npmrc",
    ".node-version",
    "tsconfig.base.json",
)
SERVICES: Mapping[str, tuple[tuple[str, ...], tuple[str, ...]]] = {
    "ingesta": (
        ("apps/market-data-worker/", "packages/contracts/", "packages/domain/", *_ROOT_FILES),
        (
            "apps/market-data-worker/test/",
            "apps/market-data-worker/integration/",
            "packages/contracts/test/",
            "packages/domain/test/",
        ),
    ),
    "operaciones": (
        (
            "apps/market-data-worker/",
            "apps/api/",
            "apps/backtest/",
            "packages/contracts/",
            "packages/domain/",
            "packages/strategy-sdk/",
            "apps/signal-engine/migrations/",
            *_ROOT_FILES,
        ),
        (
            "apps/market-data-worker/test/",
            "apps/market-data-worker/integration/",
            "apps/api/test/",
            "apps/api/integration/",
            "apps/backtest/test/",
            "packages/contracts/test/",
            "packages/domain/test/",
            "packages/strategy-sdk/test/",
        ),
    ),
    "senales": (
        (
            "apps/signal-engine/",
            "apps/backtest/",
            "apps/market-data-worker/",
            "packages/contracts/",
            "packages/domain/",
            "packages/strategy-sdk/",
            *_ROOT_FILES,
        ),
        (
            "apps/signal-engine/test/",
            "apps/signal-engine/integration/",
            "apps/backtest/test/",
            "apps/market-data-worker/test/",
            "apps/market-data-worker/integration/",
            "packages/contracts/test/",
            "packages/domain/test/",
            "packages/strategy-sdk/test/",
        ),
    ),
    "api": (
        (
            "apps/api/",
            "apps/web/",
            "apps/market-data-worker/",
            "apps/backtest/",
            "packages/contracts/",
            "packages/design-system/",
            "packages/domain/",
            "packages/prototype-data/",
            "packages/strategy-sdk/",
            *_ROOT_FILES,
        ),
        (
            "apps/api/test/",
            "apps/api/integration/",
            "apps/web/test/",
            "apps/market-data-worker/test/",
            "apps/market-data-worker/integration/",
            "apps/backtest/test/",
            "packages/contracts/test/",
            "packages/design-system/test/",
            "packages/domain/test/",
            "packages/prototype-data/test/",
            "packages/strategy-sdk/test/",
        ),
    ),
}
#: Lo que instala y compila cada versión: los filtros de los tres servicios de Render y el del motor
#: de señales.
FILTERS = (
    "@buoh/market-data-worker...",
    "@buoh/api...",
    "@buoh/web...",
    "@buoh/signal-engine...",
)
#: La compilación, de un paquete en un paquete (ADR-0028 §11, precisión del PR de la compilación de
#: uno en uno): con los cuatro filtros a la vez, la web y los `tsc` de la API y del motor de señales
#: pasaban juntos del `MemoryMax=2G` de la unidad, y systemd mataba la compilación (`oom-kill`).
#: `--stream` deja en el registro el nombre de cada paquete que compila.
BUILD_OPTIONS = ("pnpm", "--workspace-concurrency=1", "--stream")
INGEST = ("buoh-ingesta@1.service", "buoh-ingesta@2.service")
SIGNALS = ("buoh-senales@1.service", "buoh-senales@2.service")
API = "buoh-api.service"
#: Las unidades que arrancan de `actual`: su versión no se quita mientras corren.
WATCHED = (*INGEST, *SIGNALS, API, "buoh-operaciones.service")
#: Los cambios de `actual` que recuerda, y el margen, en segundos, alrededor del arranque de una
#: unidad: guarda la última versión de antes del margen y todas las de dentro, porque las horas de
#: systemd y las del estado van en segundos enteros.
PUBLISHED_MAX = 1000
PUBLISHED_SLACK_S = 2

VERSIONS = "versiones"
#: El archivo que deja una versión armada entera: una carpeta sin él es de un armado cortado.
BUILT_MARK = ".buoh-armada"
CURRENT = "actual"
STATE_FILE = "actualizador.json"
LOCK_FILE = ".bloqueo"
STATE_FORMAT = "buoh-produccion-actualizador"
FORMAT_VERSION = 1
STATE_MAX_BYTES = 256 * 1024
#: Una respuesta de GitHub, como mucho: una comparación lleva hasta 300 archivos con su diff.
RESPONSE_MAX_BYTES = 16 * 1024 * 1024
MAX_PAGES = 10
#: GitHub da como mucho 300 archivos en una comparación: con esos, despliega todo.
COMPARE_FILES_MAX = 300
VERIFIED_MAX = 1000
PREVIOUS_KEPT = 2
BUILD_TIMEOUT_S = 1800.0
#: Lo que tiene que seguir en marcha una instancia nueva antes de parar la vieja.
OBSERVE_S = 30.0
HEALTHCHECKS = re.compile(r"https://hc-ping\.com/[0-9a-f-]{36}\Z", re.ASCII)
_COMMIT = re.compile(r"[0-9a-f]{40}\Z", re.ASCII)
_REJECTIONS = ("checks_not_passed", "not_first_parent_descendant", "not_merged_by_owner")
_FAILURES = ("build_failed", "deploy_failed")


def is_commit(value: object) -> bool:
    return isinstance(value, str) and _COMMIT.match(value) is not None


def log(message: str) -> None:
    print(f"buoh-actualizar: {message}", flush=True)


class UpdaterError(Exception):
    """El actualizador no puede seguir: su estado no es el suyo."""


# -- GitHub


class GitHubUnavailableError(Exception):
    """GitHub no dio una respuesta que se pueda usar (`github_unavailable`)."""


class GitHubTransport(Protocol):
    def get(self, path: str) -> tuple[int, bytes]: ...


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


class UrllibGitHub:
    """`GET` a la API de GitHub, por HTTPS con TLS verificado, sin credencial, sin redirecciones
    ni reintentos y solo en las rutas del repositorio."""

    def __init__(self, timeout_s: float = 60.0) -> None:
        self._timeout = timeout_s
        context = ssl.create_default_context()
        self._opener = urllib.request.build_opener(
            urllib.request.HTTPSHandler(context=context), _NoRedirect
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
        request = urllib.request.Request(
            GITHUB_API + path,
            headers={
                "Accept": "application/vnd.github+json",
                "User-Agent": "buoh-produccion-actualizar",
                "X-GitHub-Api-Version": "2022-11-28",
            },
        )
        try:
            with self._opener.open(request, timeout=self._timeout) as response:
                data = response.read(RESPONSE_MAX_BYTES + 1)
                status = int(response.status)
        except urllib.error.HTTPError as error:
            return int(error.code), b""
        except (urllib.error.URLError, OSError, ValueError):
            raise GitHubUnavailableError from None
        if len(data) > RESPONSE_MAX_BYTES:
            raise GitHubUnavailableError
        return status, data


def _field(document: Any, *path: str | int) -> Any:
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
        self._transport = transport
        self._base = f"/repos/{REPOSITORY}"

    def _get(self, path: str) -> Any:
        status, data = self._transport.get(self._base + path)
        if status != 200:
            raise GitHubUnavailableError
        try:
            return json.loads(data)
        except ValueError:
            raise GitHubUnavailableError from None

    def head(self) -> str:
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
            pull = self._get(f"/pulls/{_count(_field(item, 'number'))}")
            if not isinstance(pull, dict):
                raise GitHubUnavailableError
            merged_by, base = pull.get("merged_by"), pull.get("base")
            repository = base.get("repo") if isinstance(base, dict) else None
            if (
                pull.get("merged") is True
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


@dataclass(frozen=True)
class Accepted:
    chain: tuple[str, ...]
    services: frozenset[str]


@dataclass(frozen=True)
class Rejected:
    code: str


@dataclass(frozen=True)
class Waiting:
    chain: tuple[str, ...]


def changed_services(files: set[str] | None) -> frozenset[str]:
    """Los servicios cuyo `buildFilter` toca algún archivo de `files`; `None` es «todos»."""
    if files is None:
        return frozenset(SERVICES)

    def matches(name: str, paths: tuple[str, ...]) -> bool:
        return any(name.startswith(p) if p.endswith("/") else name == p for p in paths)

    return frozenset(
        service
        for service, (paths, ignored) in SERVICES.items()
        if any(
            matches(name, paths) and not matches(name, ignored) and not name.endswith(".md")
            for name in files
        )
    )


def _checks_verdict(github: GitHub, head: str, chain: tuple[str, ...]) -> Waiting | Rejected | None:
    runs = github.checks(head)
    names = {name for name, _status, _conclusion in runs}
    if not set(REQUIRED_CHECKS) <= names or any(status != "completed" for _n, status, _c in runs):
        return Waiting(chain)
    if any(conclusion != "success" for _n, _s, conclusion in runs):
        return Rejected("checks_not_passed")
    return None


def verify(
    github: GitHub, base: str, head: str, verified: frozenset[str]
) -> Accepted | Rejected | Waiting:
    """Si `head` se puede seguir después de `base` (ADR-0028 §11), y qué servicios cambia."""
    parents: dict[str, str | None] = {}
    files: set[str] = set()
    every_file = False
    total = 0
    for page in range(1, MAX_PAGES + 1):
        document = github.compare(base, head, page)
        if _field(document, "status") != "ahead":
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
    pending = _checks_verdict(github, head, tuple(chain))
    if pending is not None:
        return pending
    return Accepted(tuple(chain), changed_services(None if every_file else files))


def verify_first(github: GitHub, head: str) -> Accepted | Rejected | Waiting:
    """La primera vuelta, sin estado: `head` solo, que se despliega entero."""
    if not github.merged_by_owner(head):
        return Rejected("not_merged_by_owner")
    pending = _checks_verdict(github, head, (head,))
    if pending is not None:
        return pending
    return Accepted((head,), frozenset(SERVICES))


# -- Lo que corre fuera del actualizador: git, pnpm y systemctl


class Runner(Protocol):
    def run(self, args: Sequence[str], *, cwd: Path, timeout_s: float) -> bool: ...

    def output(self, args: Sequence[str]) -> str | None: ...


class SubprocessRunner:
    """Cada orden sin entrada, con su salida en el diario de la unidad, y el entorno de la unidad."""

    def __init__(self, environment: Mapping[str, str]) -> None:
        self._env = dict(environment)

    def run(self, args: Sequence[str], *, cwd: Path, timeout_s: float) -> bool:
        try:
            completed = subprocess.run(
                list(args), cwd=cwd, env=self._env, stdin=subprocess.DEVNULL,
                timeout=timeout_s, check=False,
            )  # fmt: skip
        except (OSError, subprocess.TimeoutExpired):
            return False
        return completed.returncode == 0

    def output(self, args: Sequence[str]) -> str | None:
        try:
            completed = subprocess.run(
                list(args), env=self._env, stdin=subprocess.DEVNULL, capture_output=True,
                text=True, timeout=60, check=False,
            )  # fmt: skip
        except (OSError, subprocess.TimeoutExpired):
            return None
        return completed.stdout if completed.returncode == 0 else None


class Signal(Protocol):
    def send(self, ok: bool, message: str) -> None: ...


class HealthchecksSignal:
    """La vigilancia «actualizador» (ADR-0028 §10), con la dirección de su credencial."""

    def __init__(self, credentials: str | None) -> None:
        self._url: str | None = None
        if credentials:
            try:
                value = (Path(credentials) / "hc-actualizador").read_text("utf-8").strip()
            except OSError:
                value = ""
            if HEALTHCHECKS.match(value):
                self._url = value

    def send(self, ok: bool, message: str) -> None:
        if self._url is None:
            log("sin la dirección de la vigilancia «actualizador».")
            return
        request = urllib.request.Request(
            self._url + ("" if ok else "/fail"), data=message.encode("utf-8"), method="POST"
        )
        try:
            with urllib.request.urlopen(request, timeout=10):
                pass
        except (urllib.error.URLError, OSError, ValueError):
            log("la señal de la vigilancia no salió.")


# -- El estado


@dataclass(frozen=True)
class Mark:
    commit: str
    code: str


@dataclass(frozen=True)
class State:
    """`checked`, el último commit de `main` comprobado; `current` e `installed`, la versión de
    `actual` y las armadas; `pending`, los servicios con cambios sin desplegar; `published`, cada
    cambio de `actual`, con su commit y su hora en segundos Unix; `blocked`, el commit rechazado;
    `failed`, el que no se armó o no se desplegó; `verified`, los commits ya comprobados."""

    checked: str
    current: str | None = None
    installed: tuple[str, ...] = ()
    pending: frozenset[str] = frozenset()
    published: tuple[tuple[str, int], ...] = ()
    blocked: Mark | None = None
    failed: Mark | None = None
    verified: tuple[str, ...] = ()


def _invalid() -> UpdaterError:
    return UpdaterError("el estado del actualizador no es el suyo.")


def _commits(value: Any) -> tuple[str, ...]:
    if not isinstance(value, list) or not all(is_commit(v) for v in value):
        raise _invalid()
    return tuple(value)


def _mark(value: Any, codes: tuple[str, ...]) -> Mark | None:
    if value is None:
        return None
    if (
        not isinstance(value, dict)
        or set(value) != {"code", "commit"}
        or not is_commit(value["commit"])
        or value["code"] not in codes
    ):
        raise _invalid()
    return Mark(value["commit"], value["code"])


def parse_state(document: Any) -> State:
    keys = {"blocked", "checked", "current", "failed", "format", "format_version", "installed"}
    keys |= {"pending", "published", "verified"}
    if (
        not isinstance(document, dict)
        or set(document) != keys
        or document["format"] != STATE_FORMAT
        or document["format_version"] != FORMAT_VERSION
        or not is_commit(document["checked"])
        or not (document["current"] is None or is_commit(document["current"]))
        or not isinstance(document["pending"], list)
        or not set(document["pending"]) <= set(SERVICES)
        or not isinstance(document["published"], list)
        or not all(
            isinstance(item, list)
            and len(item) == 2
            and is_commit(item[0])
            and isinstance(item[1], int)
            and not isinstance(item[1], bool)
            for item in document["published"]
        )
    ):
        raise _invalid()
    return State(
        checked=document["checked"],
        current=document["current"],
        installed=_commits(document["installed"]),
        pending=frozenset(document["pending"]),
        published=tuple((item[0], item[1]) for item in document["published"]),
        blocked=_mark(document["blocked"], _REJECTIONS),
        failed=_mark(document["failed"], _FAILURES),
        verified=_commits(document["verified"]),
    )


def state_document(state: State) -> dict[str, Any]:
    def mark(value: Mark | None) -> Any:
        return None if value is None else {"code": value.code, "commit": value.commit}

    return {
        "blocked": mark(state.blocked),
        "checked": state.checked,
        "current": state.current,
        "failed": mark(state.failed),
        "format": STATE_FORMAT,
        "format_version": FORMAT_VERSION,
        "installed": list(state.installed),
        "pending": sorted(state.pending),
        "published": [list(item) for item in state.published[-PUBLISHED_MAX:]],
        "verified": list(state.verified[-VERIFIED_MAX:]),
    }


def write_atomic(path: Path, data: bytes) -> None:
    partial = path.with_name(f"{path.name}.parcial")
    try:
        partial.write_bytes(data)
        os.replace(partial, path)
    finally:
        partial.unlink(missing_ok=True)


class Updater:
    def __init__(
        self,
        root: Path,
        *,
        github: GitHub,
        runner: Runner,
        signal: Signal,
        sleep: Callable[[float], None] = time.sleep,
        now: Callable[[], float] = time.time,
    ) -> None:
        self.root = root
        self.github = github
        self.runner = runner
        self.signal = signal
        self.sleep = sleep
        self.now = now

    # -- El estado

    def load(self) -> State | None:
        path = self.root / STATE_FILE
        if not path.exists() and not path.is_symlink():
            return None
        try:
            if path.is_symlink() or path.stat().st_size > STATE_MAX_BYTES:
                raise _invalid()
            return parse_state(json.loads(path.read_bytes()))
        except (OSError, ValueError):
            raise _invalid() from None

    def save(self, state: State) -> None:
        data = json.dumps(state_document(state), sort_keys=True, separators=(",", ":"))
        write_atomic(self.root / STATE_FILE, data.encode("utf-8"))

    def recover(self, checked: str) -> State:
        """Un estado sin historia: la versión de `actual`, desde la hora de su enlace, y las carpetas
        armadas de `versiones/`, de la más vieja a la más nueva. Una unidad que arrancó antes de
        esa hora no tiene versión conocida, y entonces no quita ninguna."""
        versions = self.root / VERSIONS
        found = [
            entry
            for entry in (versions.iterdir() if versions.is_dir() else ())
            if is_commit(entry.name)
            and entry.is_dir()
            and not entry.is_symlink()
            and (entry / BUILT_MARK).is_file()
        ]
        found.sort(key=lambda entry: entry.stat().st_mtime)
        current: str | None = None
        try:
            name = os.readlink(self.root / CURRENT).rsplit("/", 1)[-1]
            linked = int(os.lstat(self.root / CURRENT).st_mtime)
        except OSError:
            name, linked = "", 0
        if any(entry.name == name for entry in found):
            current = name
        installed = tuple(e.name for e in found if e.name != current)
        return State(
            checked=checked,
            current=current,
            installed=(*installed, current) if current else installed,
            published=((current, linked),) if current else (),
        )

    def _switch(self, state: State, commit: str) -> State:
        """Cambia `actual` a `commit`, después de guardar cuándo."""
        published = (*state.published, (commit, int(self.now())))[-PUBLISHED_MAX:]
        state = replace(state, published=published)
        self.save(state)
        self._publish(commit)
        return state

    def _publish(self, commit: str) -> None:
        """El enlace `actual`, que cambia de una vez."""
        partial = self.root / f"{CURRENT}.parcial"
        partial.unlink(missing_ok=True)
        partial.symlink_to(Path(VERSIONS) / commit)
        os.replace(partial, self.root / CURRENT)

    def _ok(self, message: str) -> None:
        log(message)
        self.signal.send(True, message)

    def _fail(self, message: str) -> None:
        log(message)
        self.signal.send(False, message)

    # -- Armar

    def version_dir(self, commit: str) -> Path:
        return self.root / VERSIONS / commit

    def _fetch(self, commit: str, directory: Path) -> bool:
        source = self.root / "fuente"
        shutil.rmtree(source, ignore_errors=True)
        source.mkdir(parents=True)
        repository, archive = source / "repositorio.git", source / "arbol.tar"
        git = ("git", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always")
        steps = (
            (*git, "init", "--bare", "--quiet", str(repository)),
            (*git, "-C", str(repository), "fetch", "--quiet", "--no-tags", "--depth=1",
             CLONE_URL, commit),
            (*git, "-C", str(repository), "archive", "--format=tar", f"--output={archive}",
             f"{commit}^{{commit}}"),
        )  # fmt: skip
        try:
            for step in steps:
                if not self.runner.run(step, cwd=source, timeout_s=BUILD_TIMEOUT_S):
                    return False
            try:
                with tarfile.open(archive, "r:") as tar:
                    tar.extractall(directory, filter="data")
            except (tarfile.TarError, OSError):
                return False
            return True
        finally:
            shutil.rmtree(source, ignore_errors=True)

    def build(self, commit: str) -> bool:
        """Arma `commit` en su carpeta, como el `buildCommand` de Render. Si no, la borra."""
        directory = self.version_dir(commit)
        shutil.rmtree(directory, ignore_errors=True)
        directory.mkdir(parents=True)
        store = self.root / "cache" / "pnpm"
        filters = [f"--filter={item}" for item in FILTERS]
        ok = (
            self._fetch(commit, directory)
            # La marca la deja solo este armado, aunque el árbol del commit trajera una.
            and self._unmark(directory)
            and self.runner.run(
                ("pnpm", "install", "--frozen-lockfile", *filters, f"--store-dir={store}"),
                cwd=directory,
                timeout_s=BUILD_TIMEOUT_S,
            )
            and self.runner.run(
                (*BUILD_OPTIONS, *filters, "run", "build"), cwd=directory, timeout_s=BUILD_TIMEOUT_S
            )
        )
        if ok:
            (directory / BUILT_MARK).write_bytes(b"")
        else:
            shutil.rmtree(directory, ignore_errors=True)
        return ok

    @staticmethod
    def _unmark(directory: Path) -> bool:
        try:
            (directory / BUILT_MARK).unlink(missing_ok=True)
        except OSError:
            return False
        return True

    def built(self, commit: str) -> bool:
        return (self.version_dir(commit) / BUILT_MARK).is_file()

    # -- Desplegar

    def _properties(self, unit: str) -> dict[str, str]:
        text = self.runner.output(
            (
                "systemctl",
                "show",
                "--timestamp=unix",
                "--property=ActiveState,SubState,NRestarts,ExecMainStartTimestamp",
                unit,
            )
        )
        values: dict[str, str] = {}
        for line in (text or "").splitlines():
            key, _, value = line.partition("=")
            values[key] = value
        return values

    def _active(self, unit: str) -> bool:
        return self._properties(unit).get("ActiveState") in ("active", "activating", "reloading")

    def _running(self, unit: str) -> bool:
        """Si `unit` sigue en marcha `OBSERVE_S` después de arrancarla, sin reinicios."""
        self.sleep(OBSERVE_S)
        values = self._properties(unit)
        return (values.get("ActiveState"), values.get("SubState"), values.get("NRestarts")) == (
            "active",
            "running",
            "0",
        )

    def _systemctl(self, verb: str, unit: str) -> bool:
        return self.runner.run(("systemctl", verb, unit), cwd=self.root, timeout_s=120.0)

    def rotate(self, units: tuple[str, str]) -> bool | None:
        """El despliegue sin corte de una plantilla con dos instancias que se turnan, la captura
        (ADR-0028 §4) o el motor de señales (ADR-0026 §5); `None` si no está en marcha."""
        active = [unit for unit in units if self._active(unit)]
        if not active:
            return None
        if len(active) != 1:
            log(f"las dos instancias de {units[0].split('@')[0]}@ están en marcha.")
            return False
        old = active[0]
        new = units[1] if old == units[0] else units[0]
        if not self._systemctl("start", new) or not self._running(new):
            self._systemctl("stop", new)
            return False
        return self._systemctl("stop", old)

    def restart_api(self) -> bool | None:
        if not self._active(API):
            return None
        return self._systemctl("restart", API) and self._running(API)

    def in_use(self, state: State) -> frozenset[str] | None:
        """Las versiones de las que arrancaron las unidades en marcha: la de `actual` a la hora de
        su arranque. `None` si alguna no se sabe."""
        used: set[str] = set()
        for unit in WATCHED:
            values = self._properties(unit)
            if "ActiveState" not in values:
                return None
            if values["ActiveState"] not in ("active", "activating", "reloading"):
                continue
            started = values.get("ExecMainStartTimestamp", "")
            if not re.fullmatch(r"@[0-9]+", started):
                return None
            start = int(started[1:])
            before = [c for c, t in state.published if t < start - PUBLISHED_SLACK_S]
            if not before:
                return None
            used.add(before[-1])
            used.update(c for c, t in state.published if abs(t - start) <= PUBLISHED_SLACK_S)
        return frozenset(used)

    def deploy(self, state: State, commit: str) -> State:
        """Arma, publica y despliega `commit`; devuelve el estado que deja."""
        if not (commit in state.installed and self.built(commit)):
            if not self.build(commit):
                state = replace(state, failed=Mark(commit, "build_failed"))
                self.save(state)
                self._fail(f"build_failed {commit}")
                return state
            state = replace(state, installed=(*(c for c in state.installed if c != commit), commit))
            self.save(state)
        previous = state.current
        state = self._switch(state, commit)
        pending = set(state.pending)
        ok = True
        if "ingesta" in pending:
            ok = self.rotate(INGEST) is not False
            if ok:
                pending.discard("ingesta")
        if ok and "senales" in pending:
            ok = self.rotate(SIGNALS) is not False
            if ok:
                pending.discard("senales")
        if ok and "api" in pending:
            ok = self.restart_api() is not False
            if ok:
                pending.discard("api")
            elif previous is not None:
                # La API vuelve a la versión anterior.
                state = self._switch(state, previous)
                self.restart_api()
        if not ok:
            # El VPS sigue con su versión (ADR-0028 §11). Una captura o un motor nuevos que ya
            # quedaron en marcha siguen con la suya, y su versión se guarda mientras corran.
            if previous is not None and state.published[-1][0] != previous:
                state = self._switch(state, previous)
            state = replace(
                state,
                current=previous if previous is not None else commit,
                pending=frozenset(pending),
                failed=Mark(commit, "deploy_failed"),
            )
            self.save(state)
            self._fail(f"deploy_failed {commit}")
            return self.prune(state)
        state = replace(state, current=commit, pending=frozenset(), failed=None)
        self.save(state)
        self._ok(f"installed {commit}")
        return self.prune(state)

    def prune(self, state: State) -> State:
        """Quita las versiones que no son la actual, una de las dos anteriores ni una en marcha. Un
        commit que no se desplegó no cuenta entre las dos anteriores."""
        if state.current is None:
            return state
        used = self.in_use(state)
        if used is None:
            log("no se sabe de qué versión corre una unidad: no se quita ninguna.")
            return state
        failed = state.failed.commit if state.failed is not None else None
        previous = [c for c in state.installed if c not in (state.current, failed)]
        keep = {state.current, *previous[-PREVIOUS_KEPT:], *used}
        state = replace(state, installed=tuple(c for c in state.installed if c in keep))
        self.save(state)
        versions = self.root / VERSIONS
        for entry in versions.iterdir() if versions.is_dir() else ():
            if entry.name in state.installed:
                continue
            if entry.is_dir() and not entry.is_symlink():
                shutil.rmtree(entry, ignore_errors=True)
            else:
                entry.unlink(missing_ok=True)
        return state

    # -- Las órdenes

    def check(self) -> None:
        """`revisar`."""
        state = self.load()
        if state is not None and state.blocked is not None:
            self._fail(f"rejected {state.blocked.code} {state.blocked.commit}")
            return
        try:
            head = self.github.head()
            if state is None:
                verdict = verify_first(self.github, head)
            elif head != state.checked:
                verdict = verify(self.github, state.checked, head, frozenset(state.verified))
            else:
                verdict = None
            if (
                isinstance(verdict, Rejected)
                and verdict.code == "checks_not_passed"
                and self.github.head() != head
            ):
                # Otra fusión entre medias: la vuelta siguiente comprueba la nueva.
                self._ok("unchanged")
                return
        except GitHubUnavailableError:
            log("github_unavailable")
            return
        if isinstance(verdict, Rejected):
            if state is None:
                self._fail(f"rejected {verdict.code} {head}")
                return
            self.save(replace(state, blocked=Mark(head, verdict.code)))
            self._fail(f"rejected {verdict.code} {head}")
            return
        if isinstance(verdict, (Waiting, Accepted)) and state is not None:
            remembered = tuple(c for c in state.verified if c not in verdict.chain)
            verified = (remembered + verdict.chain)[-VERIFIED_MAX:]
            if isinstance(verdict, Waiting):
                self.save(replace(state, verified=verified))
                self._ok("unchanged")
                return
            state = replace(
                state, checked=head, pending=state.pending | verdict.services, verified=verified
            )
            self.save(state)
        elif isinstance(verdict, Waiting):
            self._ok("unchanged")
            return
        elif isinstance(verdict, Accepted):
            state = replace(
                self.recover(head), pending=verdict.services, verified=verdict.chain
            )
            self.save(state)
        assert state is not None
        if not state.pending:
            self._ok("unchanged")
            return
        if state.failed is not None and state.failed.commit == state.checked:
            self._fail(f"{state.failed.code} {state.failed.commit}")
            return
        self.deploy(state, state.checked)

    def install(self, commit: str) -> bool:
        """`<commit>`: lo instala sin preguntar a GitHub y quita la detención."""
        try:
            loaded = self.load()
        except UpdaterError:
            loaded = None
        base = loaded or self.recover(commit)
        state = replace(
            base, checked=commit, blocked=None, failed=None, pending=frozenset(SERVICES)
        )
        state = self.deploy(state, commit)
        return state.failed is None


@contextmanager
def _locked(root: Path) -> Iterator[bool]:
    with (root / LOCK_FILE).open("a") as file:
        try:
            fcntl.flock(file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield False
            return
        try:
            yield True
        finally:
            fcntl.flock(file.fileno(), fcntl.LOCK_UN)


def main(argv: Sequence[str]) -> int:
    if len(argv) != 1 or not (argv[0] == "revisar" or is_commit(argv[0])):
        print("uso: actualizador.py revisar|<commit>", file=sys.stderr)
        return 2
    (ROOT / VERSIONS).mkdir(exist_ok=True)
    updater = Updater(
        ROOT,
        github=GitHub(UrllibGitHub()),
        runner=SubprocessRunner(os.environ),
        signal=HealthchecksSignal(os.environ.get("CREDENTIALS_DIRECTORY")),
    )
    with _locked(ROOT) as acquired:
        if not acquired:
            log("otra vuelta está corriendo.")
            return 0 if argv[0] == "revisar" else 1
        try:
            if argv[0] == "revisar":
                updater.check()
            elif not updater.install(argv[0]):
                return 1
        except UpdaterError as error:
            updater._fail(f"failed {error}")
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
