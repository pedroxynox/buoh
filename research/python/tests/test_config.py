"""La configuración del servicio y sus tres credenciales (PR 4d3 de ADR-0023 §14; ADR-0023 §13):
la configuración solo admite sus claves, la carpeta de las credenciales solo admite las tres del
motor, cada credencial va solo a su cliente y ningún error ni `repr` lleva un valor."""

import json
from pathlib import Path
from typing import Any, Final

import pytest

from buoh_research import config as cf
from buoh_research import storage as sg

TOKEN: Final = "buoh_motor_" + "A" * 43
CAPTURE: Final = {"access_key_id": "lectura0123456789ab", "secret_access_key": "S" * 64}
RESEARCH: Final = {"access_key_id": "investigacion012345", "secret_access_key": "T" * 64}
CONFIG: Final = {
    "account_id": "01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e5f",
    "api_origin": "https://buoh-api.onrender.com",
    "cache_dir": "/var/cache/buoh-motor",
    "jobs_dir": "/var/lib/buoh-encargos",
    "processes": 4,
    "r2_endpoint": "https://cuenta.r2.cloudflarestorage.com",
    "state_dir": "/var/lib/buoh-motor",
    "versions_dir": "/opt/buoh-motor",
    "work_dir": "/var/tmp/buoh-motor",
}


def _config(tmp_path: Path, document: Any) -> Path:
    path = tmp_path / "motor.json"
    path.write_text(json.dumps(document))
    return path


def _credentials(tmp_path: Path, **override: Any) -> Path:
    directory = tmp_path / "credenciales"
    directory.mkdir()
    files = {
        cf.API_CREDENTIAL: TOKEN + "\n",
        cf.CAPTURE_CREDENTIAL: json.dumps(CAPTURE),
        cf.RESEARCH_CREDENTIAL: json.dumps(RESEARCH),
    }
    files.update(override)
    for name, content in files.items():
        if content is not None:
            (directory / name).write_text(content)
    return directory


def test_la_configuracion_tiene_sus_claves() -> None:
    assert frozenset(CONFIG) == cf.CONFIG_KEYS


def test_lee_la_configuracion(tmp_path: Path) -> None:
    loaded = cf.load_config(_config(tmp_path, CONFIG))
    assert loaded.api_origin == CONFIG["api_origin"]
    assert loaded.r2_endpoint == CONFIG["r2_endpoint"]
    assert loaded.processes == 4
    assert loaded.state_dir == Path("/var/lib/buoh-motor")
    assert loaded.jobs_dir == Path("/var/lib/buoh-encargos")
    assert loaded.versions_dir == Path("/opt/buoh-motor")
    assert "cuenta" not in repr(loaded)


@pytest.mark.parametrize(
    "extra",
    [
        {"postgres_password": "x"},
        {"deriv_token": "x"},
        {"r2_access_key_id": "x"},
        {"api_token": TOKEN},
    ],
)
def test_la_configuracion_no_admite_otras_claves_ni_credenciales(
    tmp_path: Path, extra: dict[str, str]
) -> None:
    with pytest.raises(cf.ConfigError) as error:
        cf.load_config(_config(tmp_path, {**CONFIG, **extra}))
    assert next(iter(extra)) in str(error.value)
    assert next(iter(extra.values())) not in str(error.value)


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("api_origin", "http://buoh-api.onrender.com"),
        ("api_origin", "https://buoh-api.onrender.com/api"),
        ("r2_endpoint", "https://cuenta.r2.cloudflarestorage.com/buoh-captura"),
        ("processes", 0),
        ("processes", 65),
        ("processes", True),
        ("processes", "4"),
        ("cache_dir", "relativa"),
        ("state_dir", "/var/../etc"),
        ("jobs_dir", "encargos"),
        ("versions_dir", "/opt/../etc"),
        ("account_id", "01934f3a-7b2c-4d4e-8f60-0a1b2c3d4e5f"),
    ],
)
def test_cada_clave_tiene_su_forma(tmp_path: Path, key: str, value: Any) -> None:
    with pytest.raises(cf.ConfigError) as error:
        cf.load_config(_config(tmp_path, {**CONFIG, key: value}))
    assert key in str(error.value)


def test_falta_una_clave(tmp_path: Path) -> None:
    document = dict(CONFIG)
    del document["work_dir"]
    with pytest.raises(cf.ConfigError, match="faltan: work_dir"):
        cf.load_config(_config(tmp_path, document))


def test_lee_las_tres_credenciales_sin_mostrarlas(tmp_path: Path) -> None:
    credentials = cf.load_credentials(_credentials(tmp_path))
    assert credentials.api_token == TOKEN
    assert credentials.capture == cf.R2Key(**CAPTURE)
    assert credentials.research == cf.R2Key(**RESEARCH)
    shown = repr(credentials) + repr(credentials.capture) + repr(credentials.research)
    for secret in (TOKEN, *CAPTURE.values(), *RESEARCH.values()):
        assert secret not in shown
    assert [field for field in cf.EngineCredentials.__dataclass_fields__] == [
        "api_token",
        "capture",
        "research",
    ]


def test_el_proceso_de_las_notas_lee_solo_el_token_de_buoh_investigacion(tmp_path: Path) -> None:
    for name in ("bien", "api", "otra"):
        (tmp_path / name).mkdir()
    assert cf.load_note_key(_credentials(tmp_path / "bien")) == cf.R2Key(**RESEARCH)
    # Sin leer la credencial de la API, que no necesita, aunque no sea válida.
    assert cf.load_note_key(
        _credentials(tmp_path / "api", **{cf.API_CREDENTIAL: "no es un token"})
    ) == cf.R2Key(**RESEARCH)
    with pytest.raises(cf.ConfigError, match="sobran: postgres"):
        cf.load_note_key(_credentials(tmp_path / "otra", postgres="secreto"))


@pytest.mark.parametrize("name", ["postgres", "deriv", "r2-captura-escritura", ".oculta"])
def test_la_carpeta_no_admite_otra_credencial(tmp_path: Path, name: str) -> None:
    directory = _credentials(tmp_path, **{name: "secreto-de-otra-cosa"})
    with pytest.raises(cf.ConfigError) as error:
        cf.load_credentials(directory)
    assert f"sobran: {name}" in str(error.value)
    assert "secreto-de-otra-cosa" not in str(error.value)


@pytest.mark.parametrize("name", sorted(cf.CREDENTIAL_FILES))
def test_falta_una_credencial(tmp_path: Path, name: str) -> None:
    with pytest.raises(cf.ConfigError, match=f"faltan: {name}"):
        cf.load_credentials(_credentials(tmp_path, **{name: None}))


@pytest.mark.parametrize(
    ("name", "content"),
    [
        (cf.API_CREDENTIAL, "buoh_motor_corta\n"),
        (cf.API_CREDENTIAL, TOKEN + "\n\n"),
        (cf.CAPTURE_CREDENTIAL, json.dumps({**CAPTURE, "bucket": "buoh-captura"})),
        (cf.CAPTURE_CREDENTIAL, json.dumps({"access_key_id": CAPTURE["access_key_id"]})),
        (
            cf.RESEARCH_CREDENTIAL,
            json.dumps({**RESEARCH, "secret_access_key": "con espacio y más"}),
        ),
        (cf.RESEARCH_CREDENTIAL, "no es JSON"),
        (cf.RESEARCH_CREDENTIAL, json.dumps({**CAPTURE, "secret_access_key": "U" * 64})),
        (cf.RESEARCH_CREDENTIAL, "x" * (cf.CREDENTIAL_MAX_BYTES + 1)),
    ],
)
def test_cada_credencial_tiene_su_forma_y_los_tokens_de_r2_son_distintos(
    tmp_path: Path, name: str, content: str
) -> None:
    with pytest.raises(cf.ConfigError) as error:
        cf.load_credentials(_credentials(tmp_path, **{name: content}))
    for secret in (TOKEN, *CAPTURE.values(), *RESEARCH.values(), "U" * 64):
        assert secret not in str(error.value)


def test_una_credencial_es_un_archivo(tmp_path: Path) -> None:
    directory = _credentials(tmp_path, **{cf.API_CREDENTIAL: None})
    (directory / cf.API_CREDENTIAL).mkdir()
    with pytest.raises(cf.ConfigError, match="no es un archivo"):
        cf.load_credentials(directory)


def test_cada_credencial_va_solo_a_su_cliente(tmp_path: Path) -> None:
    config = cf.load_config(_config(tmp_path, CONFIG))
    credentials = cf.load_credentials(_credentials(tmp_path))
    built: list[tuple[str, str, str]] = []
    origins: list[str] = []

    def s3_client(endpoint: str, key_id: str, secret: str) -> Any:
        built.append((endpoint, key_id, secret))
        return sg.s3_client(endpoint, key_id, secret)

    class Transport:
        def __init__(self, origin: str) -> None:
            origins.append(origin)

        def request(self, *_args: Any, **_kwargs: Any) -> Any:
            raise AssertionError("sin red")

    clients = cf.engine_clients(config, credentials, s3_client=s3_client, transport=Transport)
    assert built == [
        (CONFIG["r2_endpoint"], CAPTURE["access_key_id"], CAPTURE["secret_access_key"]),
        (CONFIG["r2_endpoint"], RESEARCH["access_key_id"], RESEARCH["secret_access_key"]),
    ]
    assert origins == [CONFIG["api_origin"]]
    assert isinstance(clients.capture, sg.CaptureReader)
    assert clients.capture._bucket == cf.CAPTURE_BUCKET
    assert isinstance(clients.research, sg.ResearchBucket)
    assert clients.research._bucket == cf.RESEARCH_BUCKET
    capture_key = clients.capture._client._request_signer._credentials.access_key
    research_key = clients.research._client._request_signer._credentials.access_key
    assert (capture_key, research_key) == (CAPTURE["access_key_id"], RESEARCH["access_key_id"])
    assert TOKEN not in repr(clients.api)
