"""El cliente de la API del motor (PR 4d2 de ADR-0023 §14): solo las rutas del motor, en el origen
de su configuración, con la credencial en `Authorization`, sin `Origin` ni redirecciones, y cada
respuesta validada con su contrato (ADR-0023 §13). La API es un transporte falso, sin red."""

import copy
import hashlib
import json
from collections.abc import Mapping
from typing import Any, Final

import pytest

from buoh_research import api_client as ac
from buoh_research.contracts import canonical_json
from tests.vectors import REPO_ROOT, read_json

FIXTURES: Final = REPO_ROOT / "packages" / "contracts" / "test" / "fixtures"
with (FIXTURES / "research-contracts.json").open("rb") as _file:
    RESEARCH: Final[dict[str, Any]] = json.load(_file)
SPEC: Final = RESEARCH["spec"]
SEARCH_ID: Final = RESEARCH["search_id"]
TOKEN: Final = "buoh_motor_" + "A" * 42 + "w"
REQUEST_ID: Final = "00000000-0000-4000-8000-000000000001"


def _registration() -> dict[str, Any]:
    """El registro de la especificación de los contratos, con un manifiesto por dataset."""
    datasets = []
    for series in RESEARCH["dataset_set"]["series"]:
        for segment, dataset_id in enumerate(series["dataset_ids"]):
            datasets.append(
                {
                    "dataset_id": dataset_id,
                    "sequence": series["sequence"],
                    "log_number": 1,
                    "first_segment": segment,
                    "last_segment": segment,
                    "manifest_key": f"datasets/manifests/{dataset_id}/0190/{'a' * 64}.json",
                    "manifest_document_sha256": "b" * 64,
                    "manifest_object_bytes_sha256": "b" * 64,
                }
            )
    return {
        "search_id": SEARCH_ID,
        "registered_at_utc": "2026-12-02T12:00:00.000Z",
        "dataset_set_id": RESEARCH["dataset_set_id"],
        "dataset_set": RESEARCH["dataset_set"],
        "datasets": datasets,
    }


class FakeApi:
    """Un transporte que responde lo que le dicen y guarda cada petición."""

    def __init__(self, *responses: tuple[int, object]) -> None:
        self.responses = list(responses)
        self.requests: list[tuple[str, str, dict[str, str], bytes | None]] = []

    def request(
        self, method: str, path: str, *, headers: Mapping[str, str], body: bytes | None
    ) -> ac.Response:
        self.requests.append((method, path, dict(headers), body))
        status, document = self.responses.pop(0)
        data = document if isinstance(document, bytes) else json.dumps(document).encode()
        return ac.Response(status, data)


def _set_id(dataset_set: object) -> str:
    return "sha256:" + hashlib.sha256(canonical_json(dataset_set)).hexdigest()


def _error(code: str, **extra: object) -> dict[str, object]:
    return {"error": {"code": code, "request_id": REQUEST_ID, **extra}}


def test_registra_la_busqueda_con_su_credencial_y_sin_origin() -> None:
    api = FakeApi((201, _registration()), (200, _registration()))
    client = ac.ApiClient(api, TOKEN)
    registration, created = client.register_search(SPEC)
    assert created
    assert registration == _registration()
    assert client.register_search(SPEC)[1] is False
    method, path, headers, body = api.requests[0]
    assert (method, path) == ("POST", "/api/v1/investigacion/busquedas")
    assert body == canonical_json(SPEC)
    assert headers == {
        "Accept": "application/json",
        "Accept-Encoding": "identity",
        "Authorization": f"Bearer {TOKEN}",
        "Content-Type": "application/json",
    }
    assert TOKEN not in repr(client)


def _broken(edit: str) -> dict[str, Any]:
    registration = _registration()
    datasets = registration["datasets"]
    match edit:
        case "orden":
            datasets[0], datasets[1] = datasets[1], datasets[0]
        case "secuencia":
            datasets[0]["sequence"] = datasets[-1]["sequence"]
        case "segmentos":
            datasets[0]["first_segment"] = 3
        case "falta":
            datasets.pop()
        case "conjunto":
            registration["dataset_set_id"] = "sha256:" + "0" * 64
        case "busqueda":
            registration["search_id"] = "sha256:" + "0" * 64
        case "repetido":
            # Solo el dataset repetido: el registro sigue el conjunto y su identidad.
            series = registration["dataset_set"] = copy.deepcopy(registration["dataset_set"])
            first = series["series"][0]
            first["dataset_ids"].append(first["dataset_ids"][0])
            datasets.insert(len(first["dataset_ids"]) - 1, dict(datasets[0]))
            registration["dataset_set_id"] = _set_id(series)
        case "series":
            # Solo el orden de las series.
            series = registration["dataset_set"] = copy.deepcopy(registration["dataset_set"])
            series["series"].reverse()
            order = [dataset_id for item in series["series"] for dataset_id in item["dataset_ids"]]
            datasets.sort(key=lambda item: order.index(item["dataset_id"]))
            registration["dataset_set_id"] = _set_id(series)
        case "entero":
            datasets[0]["log_number"] = 1.0
        case "forma":
            datasets[0]["log_number"] = 0
        case "campo":
            del datasets[0]["sequence"]
    return registration


@pytest.mark.parametrize(
    "edit",
    [
        "orden",
        "secuencia",
        "segmentos",
        "falta",
        "conjunto",
        "busqueda",
        "repetido",
        "series",
        "entero",
        "forma",
        "campo",
    ],
)
def test_un_registro_que_no_es_el_de_la_especificacion_o_de_su_conjunto_no_vale(edit: str) -> None:
    client = ac.ApiClient(FakeApi((201, _broken(edit))), TOKEN)
    with pytest.raises(ac.ApiUnavailableError) as error:
        client.register_search(SPEC)
    assert error.value.cause == "response_invalid"
    assert error.value.code == "api_unavailable"


def test_un_error_de_la_api_lleva_su_codigo_su_motivo_y_su_espera() -> None:
    api = FakeApi(
        (422, _error("search_rejected", reason="datasets_not_covered")),
        (429, _error("rate_limited", retry_after_seconds=30.0)),
        (503, _error("not_ready")),
    )
    client = ac.ApiClient(api, TOKEN)
    rejected = []
    for _ in range(3):
        with pytest.raises(ac.ApiRejectedError) as error:
            client.register_search(SPEC)
        rejected.append(
            (
                error.value.status,
                error.value.error,
                error.value.reason,
                error.value.retry_after_seconds,
            )
        )
    assert rejected == [
        (422, "search_rejected", "datasets_not_covered", None),
        (429, "rate_limited", None, 30),
        (503, "not_ready", None, None),
    ]
    assert error.value.code == "api_rejected"
    assert all(type(item[3]) in {int, type(None)} for item in rejected)


@pytest.mark.parametrize(
    "response",
    [
        (302, b""),
        (500, b"<html>error</html>"),
        (422, _error("search_rejected", reason="otro")),
        (200, b"\xff"),
        (201, {"search_id": SEARCH_ID}),
    ],
)
def test_una_respuesta_que_no_es_la_de_su_contrato_no_se_usa(response: tuple[int, object]) -> None:
    client = ac.ApiClient(FakeApi(response), TOKEN)
    with pytest.raises(ac.ApiUnavailableError) as error:
        client.register_search(SPEC)
    assert error.value.cause == "response_invalid"


def test_sigue_una_busqueda_registrada_por_su_identidad() -> None:
    search = {**_registration(), "spec": SPEC}
    api = FakeApi((200, search), (404, _error("not_found")))
    client = ac.ApiClient(api, TOKEN)
    assert client.search(SEARCH_ID) == search
    assert api.requests[0][:2] == ("GET", f"/api/v1/investigacion/busquedas/{SEARCH_ID}")
    assert api.requests[0][3] is None
    assert "Content-Type" not in api.requests[0][2]
    with pytest.raises(ac.ApiRejectedError) as error:
        client.search(SEARCH_ID)
    assert (error.value.status, error.value.error) == (404, "not_found")
    other = "sha256:" + "f" * 64
    with pytest.raises(ac.ApiUnavailableError):
        ac.ApiClient(FakeApi((200, search)), TOKEN).search(other)
    # Otra especificación con la misma identidad.
    with pytest.raises(ac.ApiUnavailableError):
        ac.ApiClient(FakeApi((200, {**search, "spec": {**SPEC, "seed": "2"}})), TOKEN).search(
            SEARCH_ID
        )
    for value in ["sha256:abc", SEARCH_ID.removeprefix("sha256:"), f"{SEARCH_ID}/../datasets"]:
        with pytest.raises(ValueError, match="identidad"):
            client.search(value)
    assert len(api.requests) == 2


def test_registra_el_resumen_y_comprueba_su_identidad() -> None:
    summary = RESEARCH["summary"]
    summary_id = "sha256:" + hashlib.sha256(canonical_json(summary)).hexdigest()
    answer = {
        "search_id": SEARCH_ID,
        "summary_id": summary_id,
        "summarized_at_utc": "2026-12-02T13:00:00.000Z",
    }
    api = FakeApi((201, answer), (201, {**answer, "summary_id": "sha256:" + "0" * 64}))
    client = ac.ApiClient(api, TOKEN)
    assert client.register_summary(SEARCH_ID, summary) == (answer, True)
    assert api.requests[0][:2] == ("POST", f"/api/v1/investigacion/busquedas/{SEARCH_ID}/resumen")
    assert api.requests[0][3] == canonical_json(summary)
    with pytest.raises(ac.ApiUnavailableError):
        client.register_summary(SEARCH_ID, summary)


def test_registra_un_backtest_y_comprueba_la_respuesta() -> None:
    body = {
        "search_id": SEARCH_ID,
        "backtest_id": "sha256:" + "1" * 64,
        "result_sha256": "2" * 64,
        "parity": "match",
    }
    answer = {
        **body,
        "window": "train",
        "variant": None,
        "status": "completed",
        "registered_at_utc": "2026-12-04T12:00:00.000Z",
    }
    api = FakeApi((201, answer), (200, answer), (201, {**answer, "parity": "mismatch"}))
    client = ac.ApiClient(api, TOKEN)
    assert client.register_backtest(body) == (answer, True)
    assert client.register_backtest(body) == (answer, False)
    assert api.requests[0][:2] == ("POST", "/api/v1/investigacion/backtests")
    assert api.requests[0][3] == canonical_json(body)
    with pytest.raises(ac.ApiUnavailableError):
        client.register_backtest(body)
    with pytest.raises(ValueError, match="contrato"):
        client.register_backtest({**body, "parity": "igual"})
    assert len(api.requests) == 3


FREEZES: Final = read_json("evaluation-freeze/v1", "freeze.json")


def test_pide_la_familia_y_comprueba_que_es_la_de_su_busqueda() -> None:
    """`GET /api/v1/investigacion/familias/{busqueda}` (ADR-0025 §3; PR 6b de su §15)."""
    family = FREEZES["cases"][0]["context"]["family"]
    search_id = family["search_id"]
    api = FakeApi((200, family), (200, {**family, "search_id": "sha256:" + "0" * 64}), (200, {}))
    client = ac.ApiClient(api, TOKEN)
    assert client.family(search_id) == family
    assert api.requests[0][:2] == ("GET", f"/api/v1/investigacion/familias/{search_id}")
    for _broken in range(2):
        with pytest.raises(ac.ApiUnavailableError):
            client.family(search_id)
    with pytest.raises(ValueError, match="identidad"):
        client.family("1" * 64)


def test_pide_la_congelacion_y_comprueba_la_respuesta() -> None:
    """`POST /api/v1/investigacion/congelaciones` (ADR-0025 §5; PR 6b de su §15)."""
    case = FREEZES["cases"][0]
    body = {**case["freeze"], "definition": FREEZES["definitions"][case["freeze"]["definition"]]}
    answer = {
        "search_id": body["search_id"],
        "candidate_number": body["candidate_number"],
        "freeze_id": case["freeze_id"],
        "version_id": body["strategy_version_id"],
        "evaluation_id": "01934f3a-7b2c-7d4e-8f60-000000000001",
        "pre_registration_id": "sha256:" + "4" * 64,
        "frozen_at_utc": "2026-12-23T12:00:00.000Z",
        "out_of_sample": {
            "from_utc": "2026-12-23T12:00:00.000Z",
            "to_utc": "2027-02-16T12:00:00.000Z",
            "days": 55,
        },
        "demonstration": False,
    }
    rejected = _error("freeze_rejected", reason="already_frozen")
    api = FakeApi(
        (201, answer),
        (200, answer),
        (201, {**answer, "freeze_id": "sha256:" + "0" * 64}),
        (422, rejected),
    )
    client = ac.ApiClient(api, TOKEN)
    assert client.freeze(body) == (answer, True)
    assert client.freeze(body) == (answer, False)
    assert api.requests[0][:2] == ("POST", "/api/v1/investigacion/congelaciones")
    assert api.requests[0][3] == canonical_json(body)
    with pytest.raises(ac.ApiUnavailableError):
        client.freeze(body)
    with pytest.raises(ac.ApiRejectedError) as raised:
        client.freeze(body)
    assert (raised.value.status, raised.value.error, raised.value.reason) == (
        422,
        "freeze_rejected",
        "already_frozen",
    )
    with pytest.raises(ValueError, match="contrato"):
        client.freeze({**body, "mechanism": "intuicion"})
    assert len(api.requests) == 4


def test_da_los_tramos_de_los_datasets() -> None:
    datasets = {
        "sequences": [
            {
                "sequence": "R_100",
                "data": "ticks",
                "intervals": [
                    {
                        "first_log": 1,
                        "last_log": 2,
                        "dataset_count": 3,
                        "from_utc": "2026-11-01T00:00:00.000Z",
                        "to_utc": "2026-11-02T00:00:00.000Z",
                    }
                ],
                "last_in_interval": True,
                "last_published_at_utc": "2026-11-02T00:30:56.000Z",
            }
        ]
    }
    # La forma de la versión 1, sin el último dataset, ya no vale.
    old = {
        "sequences": [
            {
                key: value
                for key, value in datasets["sequences"][0].items()
                if not key.startswith("last_")
            }
        ]
    }
    api = FakeApi((200, datasets), (200, {"sequences": [{"sequence": "R_100"}]}), (200, old))
    client = ac.ApiClient(api, TOKEN)
    assert client.datasets() == datasets
    assert api.requests[0][:2] == ("GET", "/api/v2/investigacion/datasets")
    for _ in range(2):
        with pytest.raises(ac.ApiUnavailableError):
            client.datasets()


#: La consulta de los datasets de la medición (ADR-0033 §7): las series del mercado de la
#: especificación de los contratos, con su mercado y su período.
QUERY: Final = {
    "market": {"symbol": SPEC["market"]["symbol"], "data": SPEC["market"]["data"]},
    "period": SPEC["period"],
    "series": [
        {"symbol": item["symbol"], "sequences": item["sequences"]}
        for item in SPEC["series"]
        if item["role"] != "shuffled"
    ],
}


def _selection() -> dict[str, Any]:
    registration = _registration()
    return {key: registration[key] for key in ("dataset_set_id", "dataset_set", "datasets")}


def test_pide_los_datasets_de_la_medicion_sin_registrar_nada() -> None:
    api = FakeApi((200, _selection()))
    client = ac.ApiClient(api, TOKEN)
    assert client.dataset_selection(QUERY) == _selection()
    method, path, headers, body = api.requests[0]
    assert (method, path) == ("POST", "/api/v1/investigacion/datasets/seleccion")
    assert body == canonical_json(QUERY)
    assert headers["Authorization"] == f"Bearer {TOKEN}"
    assert "Origin" not in headers


@pytest.mark.parametrize("edit", ["orden", "conjunto", "otra-secuencia", "con-busqueda"])
def test_una_seleccion_que_no_es_la_de_su_conjunto_o_de_la_consulta_no_vale(edit: str) -> None:
    selection = _selection()
    match edit:
        case "orden":
            datasets = selection["datasets"]
            datasets[0], datasets[1] = datasets[1], datasets[0]
        case "conjunto":
            selection["dataset_set_id"] = "sha256:" + "0" * 64
        case "otra-secuencia":
            # Un conjunto válido, con una secuencia que la consulta no pidió.
            query = {**QUERY, "series": [QUERY["series"][0]]}
            api = FakeApi((200, selection))
            with pytest.raises(ac.ApiUnavailableError):
                ac.ApiClient(api, TOKEN).dataset_selection(query)
            return
        case "con-busqueda":
            # El registro de una búsqueda no es una selección: lleva la búsqueda y su hora.
            selection = _registration()
    api = FakeApi((200, selection))
    with pytest.raises(ac.ApiUnavailableError):
        ac.ApiClient(api, TOKEN).dataset_selection(QUERY)


def test_unas_series_que_los_datasets_no_dan_son_un_rechazo_con_su_motivo() -> None:
    api = FakeApi((422, _error("search_rejected", reason="datasets_not_covered")))
    with pytest.raises(ac.ApiRejectedError) as raised:
        ac.ApiClient(api, TOKEN).dataset_selection(QUERY)
    assert (raised.value.status, raised.value.error, raised.value.reason) == (
        422,
        "search_rejected",
        "datasets_not_covered",
    )


def test_una_consulta_que_no_cumple_su_contrato_no_sale() -> None:
    api = FakeApi()
    with pytest.raises(ValueError, match="contrato"):
        ac.ApiClient(api, TOKEN).dataset_selection({**QUERY, "search_id": SEARCH_ID})
    assert api.requests == []


def test_un_cuerpo_de_mas_de_64_kib_no_sale() -> None:
    api = FakeApi()
    with pytest.raises(ValueError, match="64 KiB"):
        ac.ApiClient(api, TOKEN).register_search({**SPEC, "seed": "1" * ac.BODY_MAX_BYTES})
    assert api.requests == []


@pytest.mark.parametrize(
    "token", ["", "buoh_motor_", "buoh_motor_" + "A" * 42, "buoh_sesion_" + "A" * 43, TOKEN + "\n"]
)
def test_la_credencial_es_la_del_motor(token: str) -> None:
    with pytest.raises(ValueError, match="credencial"):
        ac.ApiClient(FakeApi(), token)


def test_el_transporte_solo_va_al_origen_de_su_configuracion() -> None:
    transport = ac.UrllibTransport("https://buoh-api.onrender.com")
    assert (transport.host, transport.port) == ("buoh-api.onrender.com", 443)
    assert ac.check_origin("https://localhost:8443/") == ("localhost", 8443)
    for path in [
        "/api/v1/datos/catalogo",
        "https://otro.example/api/v1/investigacion/datasets",
        "/api/v1/investigacion/datasets?x=1",
        "//otro.example/api/v1/investigacion/",
        "/api/v1/investigacion/../datos/catalogo",
        "/api/v1/investigacion/./datasets",
        "/api/v1/investigacion/%2e%2e/datos/catalogo",
        # De la versión 2, solo la de los datos.
        "/api/v2/investigacion/busquedas",
        "/api/v2/investigacion/datasets/",
        "/api/v2/investigacion/datasets?x=1",
    ]:
        with pytest.raises(ValueError, match="rutas del motor"):
            transport.request("GET", path, headers={}, body=None)


@pytest.mark.parametrize(
    "origin",
    [
        "http://buoh-api.onrender.com",
        "https://buoh-api.onrender.com/api",
        "https://usuario@buoh-api.onrender.com",
        "https://buoh-api.onrender.com?x=1",
        "https://buoh-api.onrender.com#x",
        "https://buoh-api.onrender.com:puerto",
        "https://",
        "buoh-api.onrender.com",
    ],
)
def test_el_origen_es_https_con_su_host_y_su_puerto(origin: str) -> None:
    with pytest.raises(ValueError, match=r"origen|puerto"):
        ac.UrllibTransport(origin)


# ---------------------------------------------------------------------------------------------
# La confirmación en ticks (ADR-0033 §3 a §5; PR 4a de su §9)

with (FIXTURES / "research-confirmation-contracts.json").open("rb") as _file:
    CONFIRMATION: Final[dict[str, Any]] = json.load(_file)
CONFIRMATION_ID: Final = CONFIRMATION["confirmation_id"]


def test_lee_el_resumen_registrado_de_una_busqueda() -> None:
    summary = RESEARCH["summary"]
    api = FakeApi(
        (200, summary),
        (404, _error("not_found")),
        (200, {**summary, "search_id": "sha256:" + "0" * 64}),
        (200, {**summary, "outcome": "failed"}),
    )
    client = ac.ApiClient(api, TOKEN)
    assert client.search_summary(SEARCH_ID) == summary
    assert api.requests[0][:2] == ("GET", f"/api/v1/investigacion/busquedas/{SEARCH_ID}/resumen")
    assert api.requests[0][3] is None
    with pytest.raises(ac.ApiRejectedError) as error:
        client.search_summary(SEARCH_ID)
    assert (error.value.status, error.value.error) == (404, "not_found")
    for _broken in range(2):
        with pytest.raises(ac.ApiUnavailableError):
            client.search_summary(SEARCH_ID)
    with pytest.raises(ValueError, match="identidad"):
        client.search_summary("sha256:abc")


def _confirmation_registration() -> dict[str, Any]:
    spec = CONFIRMATION["spec"]
    datasets = [
        {
            "dataset_id": "sha256:" + digit * 64,
            "sequence": sequence,
            "log_number": 1,
            "first_segment": 0,
            "last_segment": 0,
            "manifest_key": f"datasets/manifests/{digit * 8}.json",
            "manifest_document_sha256": digit * 64,
            "manifest_object_bytes_sha256": digit * 64,
        }
        for digit, sequence in zip("123456789", spec["series"]["sequences"], strict=False)
    ]
    dataset_set = {
        "schema_version": "1.0.0",
        "series": [
            {"sequence": item["sequence"], "dataset_ids": [item["dataset_id"]]} for item in datasets
        ],
    }
    return {
        "confirmation_id": CONFIRMATION_ID,
        "search_id": spec["search_id"],
        "registered_at_utc": "2027-01-02T12:00:00.000Z",
        "dataset_set_id": _set_id(dataset_set),
        "dataset_set": dataset_set,
        "datasets": datasets,
    }


def test_registra_la_confirmacion_antes_de_medir_y_comprueba_su_registro() -> None:
    spec = CONFIRMATION["spec"]
    answer = _confirmation_registration()
    other_set = copy.deepcopy(answer)
    other_set["dataset_set"]["series"][0]["sequence"] = "lotes_velas"
    other_set["datasets"][0]["sequence"] = "lotes_velas"
    other_set["dataset_set_id"] = _set_id(other_set["dataset_set"])
    api = FakeApi(
        (201, answer),
        (200, answer),
        (201, {**answer, "confirmation_id": "sha256:" + "0" * 64}),
        (201, {**answer, "search_id": "sha256:" + "0" * 64}),
        (201, {**answer, "dataset_set_id": "sha256:" + "0" * 64}),
        (201, other_set),
        (422, _error("confirmation_rejected", reason="already_confirmed")),
    )
    client = ac.ApiClient(api, TOKEN)
    assert client.register_confirmation(spec) == (answer, True)
    assert client.register_confirmation(spec) == (answer, False)
    assert api.requests[0][:2] == ("POST", "/api/v1/investigacion/confirmaciones")
    assert api.requests[0][3] == canonical_json(spec)
    for _broken in range(4):
        with pytest.raises(ac.ApiUnavailableError):
            client.register_confirmation(spec)
    with pytest.raises(ac.ApiRejectedError) as raised:
        client.register_confirmation(spec)
    assert (raised.value.error, raised.value.reason) == (
        "confirmation_rejected",
        "already_confirmed",
    )
    with pytest.raises(ValueError, match="contrato"):
        client.register_confirmation({**spec, "validation_finalists": 0})
    assert len(api.requests) == 7


def test_registra_el_resumen_de_la_confirmacion_y_comprueba_su_identidad() -> None:
    summary = CONFIRMATION["summary"]
    answer = {
        "confirmation_id": CONFIRMATION_ID,
        "summary_id": "sha256:" + CONFIRMATION["summary_sha256"],
        "summarized_at_utc": "2027-01-02T13:00:00.000Z",
        "statistics": "inconsistent",
    }
    api = FakeApi(
        (201, answer),
        (200, answer),
        (201, {**answer, "summary_id": "sha256:" + "0" * 64}),
        (201, {**answer, "confirmation_id": "sha256:" + "0" * 64}),
    )
    client = ac.ApiClient(api, TOKEN)
    assert client.register_confirmation_summary(CONFIRMATION_ID, summary) == (answer, True)
    assert client.register_confirmation_summary(CONFIRMATION_ID, summary) == (answer, False)
    assert api.requests[0][:2] == (
        "POST",
        f"/api/v1/investigacion/confirmaciones/{CONFIRMATION_ID}/resumen",
    )
    assert api.requests[0][3] == canonical_json(summary)
    for _broken in range(2):
        with pytest.raises(ac.ApiUnavailableError):
            client.register_confirmation_summary(CONFIRMATION_ID, summary)
    with pytest.raises(ValueError, match="contrato"):
        client.register_confirmation_summary(CONFIRMATION_ID, {**summary, "outcome": "failed"})
    assert len(api.requests) == 4


CONFIRMED: Final = read_json("evaluation-freeze/v1", "confirmed.json")


def test_pide_la_familia_unida_de_una_confirmacion() -> None:
    family = CONFIRMED["cases"][0]["context"]["family"]
    confirmation_id = family["confirmation_id"]
    api = FakeApi(
        (200, family),
        (200, {**family, "confirmation_id": "sha256:" + "0" * 64}),
        (200, {**family, "union": {}}),
    )
    client = ac.ApiClient(api, TOKEN)
    assert client.confirmation_family(confirmation_id) == family
    assert api.requests[0][:2] == ("GET", f"/api/v1/investigacion/familias/{confirmation_id}")
    for _broken in range(2):
        with pytest.raises(ac.ApiUnavailableError):
            client.confirmation_family(confirmation_id)
