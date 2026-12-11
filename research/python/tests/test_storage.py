"""Los buckets de R2 del motor (PR 4d2 de ADR-0023 §14): el cliente de `buoh-captura` solo lee, el
de `buoh-investigacion` solo escribe objetos nuevos con `If-None-Match: *`, y ningún error lleva el
mensaje de R2. Las respuestas de R2 son las de `Stubber`, sin red."""

import datetime
import io
from typing import Any, Final

import botocore.response
import pytest
from botocore.stub import Stubber

from buoh_research import storage as sg

ENDPOINT: Final = "https://cuenta.r2.cloudflarestorage.com"
BUCKET: Final = "buoh-captura"
KEY: Final = "datasets/sha256/" + "a" * 64


def _client() -> Any:
    return sg.s3_client(ENDPOINT, "clave", "secreto")


def _body(data: bytes) -> botocore.response.StreamingBody:
    return botocore.response.StreamingBody(io.BytesIO(data), len(data))


def test_el_cliente_es_el_de_r2_con_un_solo_intento_y_sin_sumas_que_r2_no_admite() -> None:
    client = _client()
    config = client.meta.config
    assert client.meta.endpoint_url == ENDPOINT
    assert client.meta.region_name == "auto"
    assert config.s3 == {"addressing_style": "path"}
    assert config.retries == {"total_max_attempts": 1, "mode": "standard"}
    assert config.request_checksum_calculation == "when_required"
    assert config.response_checksum_validation == "when_required"
    assert config.signature_version == "s3v4"


@pytest.mark.parametrize(
    "endpoint",
    [
        "http://cuenta.r2.cloudflarestorage.com",
        "https://cuenta.r2.cloudflarestorage.com/buoh-captura",
        "https://usuario@cuenta.r2.cloudflarestorage.com",
        "https://cuenta.r2.cloudflarestorage.com?x=1",
        "https://cuenta.r2.cloudflarestorage.com#x",
        "https://",
        "cuenta.r2.cloudflarestorage.com",
    ],
)
def test_el_endpoint_es_https_y_su_host_sin_mas(endpoint: str) -> None:
    with pytest.raises(ValueError, match="endpoint"):
        sg.s3_client(endpoint, "clave", "secreto")


@pytest.mark.parametrize("key", ["", "/a", "a/", "a//b", "a/../b", "./a", "a b", "a/é", "a" * 513])
def test_una_clave_no_tiene_segmentos_vacios_ni_puntos(key: str) -> None:
    with pytest.raises(ValueError, match="clave"):
        sg.check_key(key)


def test_el_cliente_de_buoh_captura_no_tiene_metodos_de_escritura() -> None:
    public = {name for name in dir(sg.CaptureReader) if not name.startswith("_")}
    assert public == {"get"}
    # El de `buoh-investigacion` escribe solo objetos nuevos y lee los suyos (PR 4d3): no borra.
    public = {name for name in dir(sg.ResearchBucket) if not name.startswith("_")}
    assert public == {"copy_if_absent", "get", "list_prefix", "put_if_absent"}


def test_buoh_investigacion_lee_un_objeto_con_su_tope_y_lista_un_prefijo_por_paginas() -> None:
    client = _client()
    bucket = sg.ResearchBucket(client, "buoh-investigacion")
    first = datetime.datetime(2026, 12, 2, 1, 2, 3, 456000, tzinfo=datetime.UTC)
    with Stubber(client) as stub:
        stub.add_response(
            "head_object",
            {"ContentLength": 2},
            {"Bucket": "buoh-investigacion", "Key": "estado/" + "a" * 64},
        )
        stub.add_response(
            "get_object",
            {"Body": _body(b"ab")},
            {"Bucket": "buoh-investigacion", "Key": "estado/" + "a" * 64},
        )
        assert bucket.get("estado/" + "a" * 64, 2) == b"ab"
        stub.add_response(
            "list_objects_v2",
            {
                "Contents": [{"Key": "estado/a", "Size": 3, "LastModified": first}],
                "IsTruncated": True,
                "NextContinuationToken": "siguiente",
            },
            {"Bucket": "buoh-investigacion", "Prefix": "estado/"},
        )
        stub.add_response(
            "list_objects_v2",
            {
                "Contents": [{"Key": "estado/b", "Size": 4, "LastModified": first}],
                "IsTruncated": False,
            },
            {"Bucket": "buoh-investigacion", "Prefix": "estado/", "ContinuationToken": "siguiente"},
        )
        listed = bucket.list_prefix("estado/")
        assert listed == (
            sg.ListedObject("estado/a", 3, 1_796_173_323_456),
            sg.ListedObject("estado/b", 4, 1_796_173_323_456),
        )
        # Con más objetos que su tope, no sigue leyendo.
        stub.add_response(
            "list_objects_v2",
            {
                "Contents": [
                    {"Key": "estado/a", "Size": 3, "LastModified": first},
                    {"Key": "estado/b", "Size": 3, "LastModified": first},
                ],
                "IsTruncated": False,
            },
            {"Bucket": "buoh-investigacion", "Prefix": "estado/"},
        )
        with pytest.raises(sg.ObjectReadError) as error:
            bucket.list_prefix("estado/", max_objects=1)
        assert error.value.reason == "too_large"
        stub.add_client_error("list_objects_v2", "AccessDenied", "estado", http_status_code=403)
        with pytest.raises(sg.StorageRejectedError):
            bucket.list_prefix("estado/")
        # Solo la raíz, sin las carpetas de las notas y de los estados.
        stub.add_response(
            "list_objects_v2",
            {
                "Contents": [{"Key": "estado/a", "Size": 3, "LastModified": first}],
                "CommonPrefixes": [{"Prefix": "estado/notas/"}],
                "IsTruncated": False,
            },
            {"Bucket": "buoh-investigacion", "Prefix": "estado/", "Delimiter": "/"},
        )
        assert bucket.list_prefix("estado/", delimiter=True) == (
            sg.ListedObject("estado/a", 3, 1_796_173_323_456),
        )
        stub.assert_no_pending_responses()
    with pytest.raises(ValueError, match="prefijo"):
        bucket.list_prefix("estado")


def test_lee_la_cabecera_y_despues_el_objeto_con_su_tope() -> None:
    client = _client()
    reader = sg.CaptureReader(client, BUCKET)
    with Stubber(client) as stub:
        stub.add_response("head_object", {"ContentLength": 3}, {"Bucket": BUCKET, "Key": KEY})
        stub.add_response("get_object", {"Body": _body(b"abc")}, {"Bucket": BUCKET, "Key": KEY})
        assert reader.get(KEY, 3) == b"abc"
        # Más grande que el tope: no lo pide.
        stub.add_response("head_object", {"ContentLength": 4}, {"Bucket": BUCKET, "Key": KEY})
        with pytest.raises(sg.ObjectReadError) as error:
            reader.get(KEY, 3)
        assert error.value.reason == "too_large"
        # El cuerpo es más largo que su cabecera: lee un byte más que el tope y lo rechaza.
        stub.add_response("head_object", {"ContentLength": 3}, {"Bucket": BUCKET, "Key": KEY})
        stub.add_response("get_object", {"Body": _body(b"abcd")}, {"Bucket": BUCKET, "Key": KEY})
        with pytest.raises(sg.ObjectReadError) as error:
            reader.get(KEY, 3)
        assert error.value.reason == "too_large"
        stub.assert_no_pending_responses()


@pytest.mark.parametrize(
    ("status", "code", "expected"),
    [
        (404, "404", "not_found"),
        (404, "NoSuchKey", "not_found"),
        (403, "AccessDenied", sg.StorageRejectedError),
        (500, "InternalError", sg.StorageUnavailableError),
    ],
)
def test_cada_fallo_de_lectura_tiene_su_codigo_sin_el_mensaje_de_r2(
    status: int, code: str, expected: str | type[Exception]
) -> None:
    client = _client()
    reader = sg.CaptureReader(client, BUCKET)
    with Stubber(client) as stub:
        stub.add_client_error("head_object", code, f"{ENDPOINT}/{BUCKET}", http_status_code=status)
        with pytest.raises(Exception) as error:
            reader.get(KEY, 10)
    if isinstance(expected, str):
        assert isinstance(error.value, sg.ObjectReadError)
        assert error.value.reason == expected
    else:
        assert type(error.value) is expected
        assert error.value.__cause__ is None
        assert error.value.__suppress_context__
        assert ENDPOINT not in str(error.value)
        assert BUCKET not in str(error.value)


def test_escribe_solo_si_no_existe_y_un_409_o_un_412_es_que_ya_existe() -> None:
    client = _client()
    bucket = sg.ResearchBucket(client, "buoh-investigacion")
    params = {
        "Bucket": "buoh-investigacion",
        "Key": "temporal/" + "b" * 64,
        "Body": b"datos",
        "ContentLength": 5,
        "IfNoneMatch": "*",
    }
    with Stubber(client) as stub:
        stub.add_response("put_object", {}, params)
        assert bucket.put_if_absent("temporal/" + "b" * 64, b"datos")
        stub.add_client_error("put_object", "PreconditionFailed", http_status_code=412)
        assert not bucket.put_if_absent("temporal/" + "b" * 64, b"datos")
        stub.add_client_error("put_object", "ObjectLockedByBucketPolicy", http_status_code=409)
        assert not bucket.put_if_absent("temporal/" + "b" * 64, b"datos")
        stub.add_client_error("put_object", "AccessDenied", http_status_code=403)
        with pytest.raises(sg.StorageRejectedError):
            bucket.put_if_absent("temporal/" + "b" * 64, b"datos")
        stub.add_client_error("put_object", "InternalError", http_status_code=500)
        with pytest.raises(sg.StorageUnavailableError) as error:
            bucket.put_if_absent("temporal/" + "b" * 64, b"datos")
        assert type(error.value) is sg.StorageUnavailableError
        stub.assert_no_pending_responses()


def test_la_copia_lleva_la_condicion_de_r2_y_un_412_es_que_ya_existe() -> None:
    client = _client()
    bucket = sg.ResearchBucket(client, "buoh-investigacion")
    # `Stubber` responde antes que los demás manejadores de `before-call`: la cabecera se comprueba
    # con el evento de la copia, donde boto3 deja cambiar las cabeceras antes de firmarlas.
    params: dict[str, Any] = {"headers": {}, "body": b""}
    model = client.meta.service_model.operation_model("CopyObject")
    client.meta.events.emit("before-call.s3.CopyObject", params=params, model=model, context={})
    assert params["headers"]["cf-copy-destination-if-none-match"] == "*"
    source = "temporal/" + "c" * 64
    target = "permanente/" + "c" * 64
    with Stubber(client) as stub:
        stub.add_response(
            "copy_object",
            {},
            {
                "Bucket": "buoh-investigacion",
                "Key": target,
                "CopySource": {"Bucket": "buoh-investigacion", "Key": source},
            },
        )
        assert bucket.copy_if_absent(source, target)
        stub.add_client_error("copy_object", "PreconditionFailed", http_status_code=412)
        assert not bucket.copy_if_absent(source, target)
        stub.add_client_error("copy_object", "NoSuchKey", http_status_code=404)
        with pytest.raises(sg.StorageRejectedError):
            bucket.copy_if_absent(source, target)
        stub.assert_no_pending_responses()


def test_rechaza_un_bucket_o_una_clave_que_no_son_de_r2() -> None:
    with pytest.raises(ValueError, match="bucket"):
        sg.CaptureReader(_client(), "Buoh_Captura")
    reader = sg.CaptureReader(_client(), BUCKET)
    with pytest.raises(ValueError, match="clave"):
        reader.get("../logs/000002", 10)
    with pytest.raises(ValueError, match="tope"):
        reader.get(KEY, -1)
