# Contratos de dominio y eventos

## Autoridad y alcance

Desde F1.1, [`packages/contracts`](../../packages/contracts/) es canónico para estructura, tipos y validación runtime; este documento conserva semántica y decisiones. Los JSON Schema de `packages/contracts/generated/json-schema` se generan desde Zod y no se editan manualmente.

Las validaciones que JSON Schema no expresa —hashes derivados, orden, cardinalidad entre artifacts y relaciones entre campos— permanecen en los esquemas runtime y sus pruebas. Un consumidor no debe sustituir la validación runtime por validar únicamente el JSON Schema. Las invariantes entre artefactos de un dataset (conteos, orden canónico, unión tick→raw, referencias de incidencias, procedencia y extremos temporales) están en `validateDatasetConsistency`, que usan el verificador de vectores y `data:replay` en ambos modos.

Fase 1 implementa `SourceEvent`, `MarketTick`, `DataQualityIncident`, `OperationalConditionEvent`, `IngestionCursor`, `DatasetManifest`, `PublishedManifestRecord` y `HealthReport`. F1.4b añade `SourceCatalogSnapshot` ([ADR-0012](adr/0012-catalogo-y-adaptador-publico-de-deriv.md)); F2.1, `LiveDerivationCheckpoint` ([ADR-0017](adr/0017-punto-de-control-de-la-derivacion-en-vivo.md)); F2.3, los mensajes de la API y `AuditEvent` ([ADR-0019](adr/0019-api-cuentas-y-auditoria.md)); y F2.5b, los [registros de los lotes](#registros-de-los-lotes) y `MarketTick` 1.1.0 ([ADR-0021](adr/0021-mercados-reales-y-fuentes-de-investigacion.md) §4); F2.6, [`StrategyDefinition`](#strategydefinition) ([ADR-0022](adr/0022-modelo-de-estrategia.md)); y F2.6b, los de la [investigación](#investigación) y `AuditEvent` 1.1.0 ([ADR-0023](adr/0023-motor-de-investigacion.md)). Señales y ejecución permanecen conceptuales.

## Evidencia de F1.1

- Zod 4 mantiene contratos estrictos y uniones discriminadas.
- `canonicalize` implementa RFC 8785 para IDs y hashes estructurados.
- `pnpm run schemas:generate` produjo ocho JSON Schema en F1.1, nueve desde F1.4b con `SourceCatalogSnapshot`, diez desde F2.1 con `LiveDerivationCheckpoint`, once desde F2.3 con `AuditEvent`, quince desde el PR 4b de ADR-0021 con los registros de los lotes y dieciséis desde el PR 2 de ADR-0022 con `StrategyDefinition`; `schemas:check` detecta deriva.
- `pnpm run test:vectors` verifica manifiestos, raw hashes, IDs derivados, publicaciones y escenarios principal/cero-ticks sin red.
- Desde F1.2, `test:vectors` además regenera con `packages/domain` todos los artefactos de ambos escenarios y los compara byte a byte.

## Taxonomías independientes

| Eje | Valores |
|---|---|
| `deployment_environment` | `development`, `test`, `staging`, `production` |
| `execution_mode` | `disabled`, `shadow`, `demo`, `real` |
| `strategy_lifecycle` | `draft`, `reviewed`, `active`, `paused`, `retired` |
| `service_health` | `starting`, `healthy`, `degraded`, `recovering`, `paused`, `failed` |

Fase 1 usa `execution_mode = disabled`. Un servicio pausado no cambia de entorno ni modo.

## Escalares canónicos

| Tipo | Regla |
|---|---|
| `SchemaVersion` | SemVer estable `MAJOR.MINOR.PATCH` |
| `UtcTimestampMs` | RFC 3339 UTC con exactamente tres decimales y `Z`; se valida calendario real |
| `DecimalString` | base 10, sin exponente, separador, `+` ni ceros iniciales no significativos; cotización con exactamente `pip_size` decimales |
| `Sha256Hex` | 64 caracteres hexadecimales minúsculos, sin prefijo |
| `DatasetId` | `sha256:` seguido por `Sha256Hex` |
| `UuidV7` | UUID versión 7 minúsculo y variante RFC 4122 |
| `DerivedEventId` | `sha256:` + SHA-256 de JCS del evento sin su campo ID |
| `EventRef` | `UuidV7 | DerivedEventId` |
| `ConditionKey` | `<condition_type>:sha256:<Sha256Hex>` según tabla de identidad |
| `Symbol` | string no vacío; conserva valor oficial de fuente |
| `NonNegativeInteger` | entero seguro entre 0 y `Number.MAX_SAFE_INTEGER` |

## Canonicalización y orden

- Hash estructurado: JSON Canonicalization Scheme RFC 8785, UTF-8 y SHA-256.
- Hash lógico de secuencia: cada registro en JCS, unido por `\n`, con newline final.
- Conjuntos como `symbols` y `related_refs` son únicos y ordenados.
- Source events conservan orden de observación.
- Ticks de dataset se ordenan por `event_time_utc`, `tick_fingerprint_sha256`, `observation_id`.
- Incidencias se ordenan por `observed_at_utc`, `incident_type`, `incident_id`.
- Implementación: `packages/domain/src/quality.ts` produce este orden y `packages/contracts/src/dataset-consistency.ts` lo valida, cada uno con sus propios comparadores por unidades UTF-16. Deben cambiar a la vez ([estado del código](estado-del-codigo.md) D-06).
- Las entradas de `SourceCatalogSnapshot` se ordenan por `underlying_symbol` en unidades UTF-16: `deriveCatalogSnapshot` (`packages/domain/src/catalog.ts`) las ordena y `isSortedUnique` (`packages/contracts`) lo valida, los dos con el operador `<` de JavaScript.
- Las `offers` de `ContractOffer` se ordenan por `contract_type` y `expiry_type` en unidades UTF-16, con el operador `<`, y los `intervals` de `TradingSession`, por su hora, sin solaparse ni tocarse. Los valida `packages/contracts`, y los ordenan las reglas de los lotes (`deriveContractOffer` y `deriveTradingSessions`, en `packages/domain/src/batch-rules.ts`). Los horarios, los contratos y las cotizaciones de un dataset se ordenan por `received_at_utc`, `observation_id` y `symbol`, con el mismo operador (`compareBatchRecords`). Las velas se ordenan por `open_time_utc` y `symbol`, y los ticks de la historia, como los de los datasets en vivo, por `event_time_utc`, huella y observación. Desde el PR 5d1 de [ADR-0021](adr/0021-mercados-reales-y-fuentes-de-investigacion.md) §9, `validateDatasetConsistency` valida también el orden de las velas, los horarios, los contratos y las cotizaciones de un dataset de los lotes, con sus propios comparadores, que deben coincidir con los de las reglas.
- El orden de las condiciones operativas (`occurred_at_utc`, `condition_event_id`; ver `OperationalConditionEvent`) está implementado tres veces: `compareConditions` en `packages/domain/src/quality.ts`, por unidades UTF-16, y `validateConditionCausality` y `reduceOpenConditions` en `packages/contracts/src/conditions.ts`, con `localeCompare`. Coinciden porque los dos campos tienen formato fijo ([estado del código](estado-del-codigo.md) D-13).
- IDs de source events se obtienen de un generador UUIDv7 inyectable y se reutilizan en replay.
- `incident_id` y `condition_event_id` son `DerivedEventId`: se calculan después de ordenar referencias sobre todos los campos del evento excepto el propio ID; luego se inserta el ID sin recalcularlo.

## `SourceEvent`

Unión estricta y append-only. Todas las ramas rechazan campos desconocidos.

### `RawSourceFrame`

```text
kind: "raw_source_frame"
schema_version: SchemaVersion
observation_id: UuidV7
source: string
connector_version: string
connection_id: UuidV7
received_at_utc: UtcTimestampMs
payload_utf8: string
raw_payload_sha256: Sha256Hex
```

El hash se calcula sobre bytes UTF-8 exactos de `payload_utf8`, sin parsear ni reserializar. Se rechazan strings JavaScript con surrogates aislados porque no representan texto Unicode bien formado. Un payload inválido respecto al esquema de fuente sigue siendo raw válido si pudo persistirse.

### `ConnectionOpened`

```text
kind: "connection_opened"
schema_version: SchemaVersion
event_id: UuidV7
source: string
connection_id: UuidV7
occurred_at_utc: UtcTimestampMs
supersedes_connection_id: UuidV7 | null
```

### `ConnectionClosed`

```text
kind: "connection_closed"
schema_version: SchemaVersion
event_id: UuidV7
source: string
connection_id: UuidV7
occurred_at_utc: UtcTimestampMs
closure_type: "requested" | "remote" | "transport_error" | "timeout"
affected_symbols: Symbol[]                  # únicos y ordenados; vacío si aún no había suscripción o en el corte semanal sin cerrar la conexión (ADR-0031 §5)
reason: string no vacío
```

### `HistoryRecoveryResult`

Campos comunes:

```text
kind: "history_recovery_result"
schema_version: SchemaVersion
event_id: UuidV7
source: string
connection_id: UuidV7
occurred_at_utc: UtcTimestampMs
from_event_time_utc: UtcTimestampMs
to_event_time_utc: UtcTimestampMs
symbol: Symbol
status: "complete" | "partial" | "unavailable"
```

Restricciones por `status`:

- `complete`: requiere `recovered_event_count: NonNegativeInteger`; prohíbe `reason`.
- `partial`: requiere `recovered_event_count: NonNegativeInteger` y `reason`.
- `unavailable`: requiere `reason`; prohíbe `recovered_event_count`.

`from_event_time_utc <= to_event_time_utc`.

Desde el PR 3 de [ADR-0015](adr/0015-reconexion-recuperacion-y-salud-f1-5.md) §13 (§4), una conexión del worker de Deriv sabe construirlo con `ticks_history` y persistirlo por la misma cola que los frames, así que queda después del primer tick posterior al cierre:

- `connection_id` es la conexión que recuperó; `from_event_time_utc`, el high-watermark del inicio del hueco + 1 ms, y `to_event_time_utc`, el primer tick posterior al último cierre − 1 ms. Es el rango que las reglas aceptan para decidir el hueco;
- `complete`: las páginas son válidas, cubren el rango pedido y traen el tick del high-watermark y el primer tick posterior, con la misma cotización que se recibió, en decimal canónico con el `pip_size` de la respuesta. `recovered_event_count` cuenta los ticks entre los dos, sin incluirlos; en `partial`, los de las páginas válidas;
- `partial` y `unavailable` llevan uno de estos motivos: `history_page_limit`, `history_error_response`, `history_invalid`, `history_timeout`, `history_boundary_missing` o `history_boundary_mismatch`. `unavailable` significa que falló la primera página. Si se cumple más de uno, va el primero en este orden: una página que falla (`history_error_response`, `history_invalid` o `history_timeout`), un extremo con otra cotización (`history_boundary_mismatch`), el tope de páginas sin llegar al inicio del rango (`history_page_limit`) y un extremo que falta (`history_boundary_missing`);
- un intento que termina con `history_error_response`, `history_timeout` o `history_boundary_missing` se repite, con 30 000 ms entre intentos y hasta tres en total. Solo se persiste el resultado del último intento.

Desde el PR 4, lo pide la sesión de ingesta (`startDerivSession`) por la conexión nueva, 2000 ms después del primer tick durable posterior al cierre (ADR-0015 §4, «Cuándo»).

## `IngestionCursor`

Estado operativo PostgreSQL, actualizado transaccionalmente después de confirmar durabilidad; no forma parte de `ConnectionClosed`:

```text
schema_version: SchemaVersion
source: string
symbol: Symbol
connection_id: UuidV7
active_segment_index: NonNegativeInteger
source_event_count: NonNegativeInteger
last_durable_source_event_id: UuidV7
last_durable_observation_id: UuidV7 | null
high_watermark_event_time_utc: UtcTimestampMs | null
updated_at_utc: UtcTimestampMs
```

El procedimiento de desconexión persiste primero `ConnectionClosed` y luego consulta/snapshot el cursor por símbolo. Un cursor nunca avanza por un evento no confirmado como durable.

Decidido en [ADR-0015](adr/0015-reconexion-recuperacion-y-salud-f1-5.md) §6 y persistido desde el PR 5 de su secuencia: la sesión de ingesta lo guarda en la tabla append-only `ingestion_cursors`, en versiones contiguas por fuente y símbolo, después de cada `ConnectionClosed` durable, también uno reparado, y al parar. `connection_id` es la conexión del último evento durable. `active_segment_index`, `source_event_count`, `last_durable_source_event_id` y `last_durable_observation_id` son los del log de la fuente en ese momento: segmento abierto, eventos durables, último evento y último raw. `high_watermark_event_time_utc` es el del símbolo: la hora de su tick durable más tardío. Al arrancar, el último evento del cursor del símbolo tiene que estar en el índice del log, y ningún cursor de la fuente puede ser de otro símbolo: un log lo escribe una sesión de un solo símbolo.

## `LiveDerivationCheckpoint`

Decidido en [ADR-0017](adr/0017-punto-de-control-de-la-derivacion-en-vivo.md) (F2.1). Desde el PR 2 de su secuencia, `LiveDerivationCheckpoint` 1.0.0 está en `packages/contracts`, con su esquema Zod y su JSON Schema, y el pliegue que lo produce está en `packages/domain`. Desde el PR 3, `ingest` lo escribe en su tabla. Desde el PR 4, el arranque, la reparación de cierres y la vigilancia de huecos de la sesión parten de él, y desde el PR 5, `data:health`.

Es el estado vivo de un log al final de un segmento cerrado: lo que la derivación del log hasta ese segmento deja para los lectores en vivo (arranque, reparación de cierres, vigilancia de huecos y `data:health`). No es un artefacto de dataset ni participa en ningún `dataset_id`.

```text
schema_version: SchemaVersion
source: string
symbol: Symbol
segment_index: NonNegativeInteger
segment_logical_content_sha256: Sha256Hex
event_count: NonNegativeInteger
raw_frame_count: NonNegativeInteger
versions: LiveCheckpointVersions
state: LiveDerivationState
```

- **Identidad del log:** `source`, `symbol` y el segmento cerrado *k* que cubre (`segment_index`), con su `logical_content_sha256` y los conteos acumulados de eventos y de raw frames de los segmentos 0 a *k*, que se comprueban contra `closed_source_segments`.
- **Versiones** (`versions`): `connector_version`, `quality_rule_version`, `quality_profile_sha256`, `source_schema_sha256` del esquema de fuente guardado, `segment_policy_version`, `source_event_schema_version` y `live_state_version`, la versión del formato del estado vivo (`LIVE_STATE_VERSION`, hoy 1.0.0). Esta última es un campo propio, distinto de `schema_version`, que sube con cualquier cambio de lo que el pliegue produce para un mismo log. Si alguna versión no coincide con la del lector, el punto de control no se usa ni se migra: el estado se reconstruye por partes. Uno con otro enlace o con otro SHA-256 tampoco se usa, y deja una alerta.
- **Estado vivo** (`state`):
  - `watermarks`: el high-watermark de cada símbolo, con la `observation_id` del tick que lo fijó y el tick canónico de ese instante (`observation_id`, `quote_decimal` y `tick_fingerprint_sha256`);
  - `pending_continuity`: la continuidad pendiente de cada símbolo, como en `deriveMarketData` (inicio, último cierre, `exceeded` y fin), con los ticks de los extremos del hueco. Del inicio guarda el primer tick observado y el canónico. Del fin, cuando se conoce, guarda el canónico del instante siguiente al rango pendiente y el primero observado con el menor tiempo posterior;
  - `open_conditions`: cada apertura sin resolver, completa, con su incidencia causal y, para `connection_lost`, la `connection_id` cerrada;
  - `previous_connection`: la última conexión abierta y la hora de su cierre, si lo tiene;
  - `last_connection_event_time_utc`, `last_raw` (su `observation_id` y su hora de recepción) y `connected_in_log`, para la salud;
  - `last_event_connection_id` y `symbol_not_allowed_seen`, para el arranque.

  Las incidencias y condiciones que abren o resuelven algo tienen los mismos cuerpos e IDs derivados que en `deriveMarketData`.
- **Validación runtime:** además de la forma, que describe el JSON Schema, el esquema runtime exige `watermarks` y `pending_continuity` en orden de símbolo, y `open_conditions` en orden de `condition_key`, sin repetir. Cada condición abierta tiene que ser una apertura que cita a su incidencia, del mismo tipo y el mismo símbolo, con la fuente del punto de control en las dos. Lleva `closed_connection_id` solo si es `connection_lost`. Su `condition_key` tiene que ser la que el pliegue usa para resolverla, como en `validateConditionCausality`: la de esa conexión en un `connection_lost` (`deriveConnectionConditionKey`) y la del rango, la fuente y el símbolo de su incidencia en un `event_gap_unresolved` (`deriveGapConditionKey`). `raw_frame_count` no puede superar `event_count`.
- **Derivación** (`packages/domain`): `foldLiveDerivation` aplica eventos sobre un estado vivo con las mismas reglas que `deriveMarketData` (`derivation-rules.ts`), y falla donde ella falla. También falla con un resultado `partial` o `unavailable` que no cubre exactamente el hueco pendiente (ADR-0017 §3). `liveDerivationView` da lo que usan los lectores. `buildLiveDerivationCheckpoint` arma y valida el punto de control, y `liveCheckpointDigests` da el SHA-256 de su JCS completo, que comprueba la integridad, y el de sus versiones, que entra en la clave.
- **Equivalencia:** la prueba del dominio compara el pliegue con `deriveMarketData` en cada límite entre eventos del vector v1, de los logs sintéticos escritos a mano y de 600 logs aleatorios del dominio de ADR-0017 §3, con semilla fija y cuatro perfiles: el de medición, uno con umbrales, desde el PR 5 de [ADR-0020](adr/0020-datasets-vivos.md) §13, uno con umbrales y las reglas 3.0.0 y, desde el PR 2a de [ADR-0031](adr/0031-historia-de-las-paradas-previstas.md), uno con umbrales y las reglas 5.0.0. Los logs escritos a mano para un perfil con umbrales también se comparan con los dos últimos. La prueba de los 600 logs tiene un plazo de 240 s: con 450 logs tardaba unos 30 s en un runner rápido de CI, y con 600, unos 16 s en el sandbox el 2026-12-17; y el 2026-11-28, en un runner lento, pasó de su plazo anterior de 60 s.
- **Vector:** `packages/domain/test/fixtures/live-checkpoints.ndjson` fija en JCS, con sus SHA-256, el punto de control de cada límite de segmento del vector v1 y de los logs sintéticos escritos a mano. La prueba fija además el SHA-256 de cada log del vector para cada `live_state_version`, así que un cambio que altere uno de esos estados sin subir la versión falla en CI. Un log nuevo solo añade su digest.
- **Persistencia** (desde el PR 3): la tabla append-only `live_derivation_checkpoints` (migración `0005`), con el punto de control entero en JCS y su SHA-256, el mismo de `liveCheckpointDigests`. Su clave es única por fuente, segmento y SHA-256 de las versiones, y la hora de escritura no entra en el hash. Solo la escribe `ingest`, con el bloqueo de la fuente, después de cada cierre de segmento durable (`LiveCheckpointWriter`, en `apps/market-data-worker`). Quien lo lee lo usa solo si pasa las comprobaciones de ADR-0017 §6 (`checkStoredCheckpoint`): integridad, identidad y enlace con `closed_source_segments`, en ese orden.
- **Lectura** (desde el PR 4, `apps/market-data-worker/src/source-log/live-reader.ts`): un lector toma la foto del segmento abierto, busca el último punto de control válido por debajo de él (`LiveCheckpointLookup`, que en una sesión comparten los lectores y quien escribe, y avisa una sola vez de cada fila rechazada) y aplica después los segmentos cerrados posteriores, de uno en uno, y los eventos del abierto. Así el estado vivo es el del log durable entero sin leer los segmentos anteriores al punto de control. Desde el PR 5, `data:health` lee así el log desde fuera del proceso que ingiere, sin escribir nada: busca el punto de control por debajo del segmento abierto del estado del log que leyó (`readLogState`), en otra consulta, y como las filas de los segmentos cerrados y de los puntos de control nunca cambian, uno que se cierra mientras tanto no se aplica dos veces. Sin uno válido reconstruye el estado vivo en memoria, y si su plazo se cumple mientras lo hace, da `paused` con la alerta `data_health_checkpoint_rebuild_incomplete` (ADR-0017 §6).

## `MarketTick`

Proyección regenerable de un raw válido:

```text
schema_version: SchemaVersion              # "1.0.0" o "1.1.0"; history_download, solo en la 1.1.0
observation_id: UuidV7
source: string
connector_version: string
symbol: Symbol
event_time_utc: UtcTimestampMs
received_at_utc: UtcTimestampMs
quote_decimal: DecimalString
pip_size: entero 0..18
origin: "stream" | "history_recovery" | "history_download"   # el último, solo en la 1.1.0
raw_payload_sha256: Sha256Hex
tick_fingerprint_sha256: Sha256Hex
quality_flags: QualityIncidentType[]
```

`quality_flags` es único y lexicográficamente ordenado. El fingerprint usa exactamente:

```json
{
  "event_time_utc": "...",
  "pip_size": 3,
  "quote_decimal": "...",
  "source": "...",
  "symbol": "..."
}
```

Dos observaciones pueden compartir fingerprint sin compartir `observation_id`. El adaptador conserva el lexema numérico del payload o usa decimal exacto para producir `quote_decimal`; no deriva la cotización mediante aritmética binaria de `JSON.parse`.

Un tick del flujo (`origin: "stream"`) es el único de su observación. Desde las reglas 3.0.0, un tick que trae la historia (`origin: "history_recovery"`) lleva el `observation_id`, el `raw_payload_sha256`, el `received_at_utc`, la fuente y el conector del frame `history` que lo trajo, así que varios ticks comparten el `observation_id` de su frame y se distinguen por `event_time_utc` (ver «Semántica ejecutable de reglas 3.0.0»).

Desde el PR 4b de [ADR-0021](adr/0021-mercados-reales-y-fuentes-de-investigacion.md) §9 hay dos versiones. La 1.1.0 suma el origen `history_download`, el de los ticks de la descarga de la historia de un año (ADR-0021 §4); el esquema runtime solo lo admite con `schema_version` 1.1.0, y la 1.0.0 es la que siguen produciendo la captura y los datasets vivos. Qué versión admite cada dataset lo siguen comprobando `validateDatasetConsistency` y el replay, con la del manifiesto. Un tick `history_download` lleva la procedencia del frame `history` que lo trajo, como uno de `history_recovery`, y nunca la marca `delivery_delayed`: se recibe mucho después de su hora, así que no tiene retraso de entrega, y en el backtest su instante es su hora de la fuente ([ADR-0024](adr/0024-semantica-del-backtest.md) §4). Como la historia y la captura son de la misma fuente, un mismo tick tiene la misma huella en las dos.

## `DataQualityIncident`

```text
schema_version: SchemaVersion
incident_id: DerivedEventId
incident_type: QualityIncidentType | "contract_rejected" | "candle_repeated" | "candle_missing" | "tick_gap"   # DataQualityIncidentType; los tres primeros de estos cuatro, solo con los esquemas 3.0.0 y 3.1.0, y tick_gap, solo con el 3.1.0; no son marcas de tick ni de vela
severity: "info" | "warning" | "error" | "critical"
quality_rule_version: SchemaVersion
source: string
symbol: Symbol | null
observed_at_utc: UtcTimestampMs
observed_ref: EventRef
related_refs: EventRef[]
evidence: QualityEvidence
```

`symbol = null` solo se permite para incidencias de conexión o recursos sin símbolo conocido y, desde el esquema de incidencias 2.0.0, para `invalid_source_frame` sin símbolo atribuible (reglas de calidad 2.0.0). El esquema 3.0.0, el de las [reglas de los lotes 4.0.0](#semántica-ejecutable-de-las-reglas-de-los-lotes-400) y de las [6.0.0](#semántica-ejecutable-de-las-reglas-de-los-lotes-600), lo admite igual y suma `contract_rejected`, `candle_repeated` y `candle_missing`, que solo existen con él y con el 3.1.0. El 3.1.0, el de las reglas de los lotes 4.1.0 (desde el PR 6b de ADR-0021 §9), es el 3.0.0 más `tick_gap`, que solo existe con él. `related_refs` es único y ordenado. `evidence` rechaza campos desconocidos y se discrimina por `incident_type`:

| `incident_type` | `evidence` exacta |
|---|---|
| `invalid_source_frame` | `{ raw_payload_sha256: Sha256Hex, reason: string }` |
| `duplicate_exact` | `{ tick_fingerprint_sha256: Sha256Hex }` |
| `source_time_conflict` | `{ event_time_utc: UtcTimestampMs, tick_fingerprints: [Sha256Hex, Sha256Hex] }`, tuple ordenada y distinta |
| `out_of_order` | `{ event_time_utc: UtcTimestampMs, high_watermark_utc: UtcTimestampMs }` |
| `delivery_delayed` | `{ delay_ms: NonNegativeInteger, maximum_delivery_delay_ms: NonNegativeInteger }` con `delay_ms > maximum` |
| `connection_lost` | `{ affected_symbols: Symbol[], closure_type: "remote" | "transport_error" | "timeout", reason: string }` |
| `event_gap_unresolved` | `{ from_event_time_utc: UtcTimestampMs, to_event_time_utc: UtcTimestampMs, reason: string }` |
| `persistence_unavailable` | `{ stage: PersistenceStage, reason: string }` |
| `source_limit_exceeded` | `{ resource: SourceResource, unit: LimitUnit, observed_value: NonNegativeInteger, maximum_value: NonNegativeInteger }` con `observed_value > maximum_value` |
| `candle_repeated` | `{ open_time_utc: UtcTimestampMs, first_candle_fingerprint_sha256: Sha256Hex, candle_fingerprint_sha256: Sha256Hex }`; `warning` si las dos huellas son iguales y `error` si no; solo con los esquemas 3.0.0 y 3.1.0 |
| `contract_rejected` | `{ raw_payload_sha256: Sha256Hex, error_code: string, contract_type: "MULTUP" \| "MULTDOWN", multiplier_decimal: DecimalString }`, con el multiplicador mayor que cero; solo con los esquemas 3.0.0 y 3.1.0 |
| `candle_missing` | `{ from_open_time_utc: UtcTimestampMs, to_open_time_utc: UtcTimestampMs }`: la apertura de la primera y de la última vela que faltan de un tramo seguido, las dos incluidas, en minutos enteros y sin invertirse; siempre `error`; solo con los esquemas 3.0.0 y 3.1.0 (desde el PR 5d1 de ADR-0021 §9) |
| `tick_gap` | `{ from_event_time_utc: UtcTimestampMs, to_event_time_utc: UtcTimestampMs, maximum_tick_gap_ms: NonNegativeInteger }`: el primer y el último segundo de un tramo seguido sin ticks de la historia, los dos incluidos, en segundos enteros y sin invertirse, y el umbral de su símbolo, en segundos enteros y mayor que cero; el tramo dura al menos el umbral; siempre `error`; solo con el esquema 3.1.0 (desde el PR 6b de ADR-0021 §9) |

```text
PersistenceStage =
  raw_object_write | source_event_index | normalized_object_write |
  incident_write | manifest_write | manifest_commit

SourceResource =
  websocket_frame | in_memory_queue_events | in_memory_queue_bytes |
  schema_archive | schema_entry | schema_entries | schema_expanded

LimitUnit = bytes | events | entries
```

La unidad válida está fijada por recurso: `websocket_frame`, `in_memory_queue_bytes`, `schema_archive`, `schema_entry` y `schema_expanded` usan `bytes`; `in_memory_queue_events` usa `events`; `schema_entries` usa `entries`. Los umbrales de rotación de segmento no son incidencias.

## `OperationalConditionEvent`

Registro append-only separado de la observación de calidad. Permite derivar qué condiciones siguen abiertas sin mutar incidencias:

```text
schema_version: SchemaVersion
condition_event_id: DerivedEventId
condition_key: ConditionKey
condition_type: "connection_lost" | "event_gap_unresolved" |
                "persistence_unavailable" | "source_limit_exceeded"
action: "opened" | "resolved"
source: string
symbol: Symbol | null
occurred_at_utc: UtcTimestampMs
cause_refs: EventRef[]                       # no vacío, único y lexicográficamente ordenado
resolution_reason: string                    # requerido solo si action = resolved
```

`resolution_reason` está requerido solo para `resolved` y prohibido para `opened`.

`condition_event_id` autentica el evento, pero `condition_key` depende de su causa. Por ello, todo lote de condiciones debe atravesar `validateConditionCausality({ sourceEvents, incidents, conditions })`; validar eventos aislados no autoriza persistencia ni salud. Los rechazos contextuales usan `ContractContextError` con `code`, `path` y `context` estables.

`condition_key` tiene forma `<condition_type>:sha256:<digest>`, donde digest es SHA-256 de JCS de la identidad:

| Tipo | Identidad para digest |
|---|---|
| `connection_lost` | `{ source, closed_connection_id }` |
| `event_gap_unresolved` | `{ source, symbol, from_event_time_utc, to_event_time_utc }` |
| `persistence_unavailable` | `{ source, stage }` |
| `source_limit_exceeded` | `{ source, resource }` |

Un reducer ordena por `occurred_at_utc`, `condition_event_id`; la última acción de cada clave determina estado. Resolver clave inexistente o abrir dos veces sin resolución es inválido. `open_condition_types` contiene tipos cuya última acción es `opened`.

Transiciones derivables:

- `ConnectionClosed` no solicitado abre `connection_lost`; `ConnectionOpened.supersedes_connection_id` igual al cierre la resuelve.
- `HistoryRecoveryResult.unavailable` abre el gap de su rango; `partial` abre o mantiene el mismo rango y no lo resuelve; `complete` con idénticos fuente, símbolo y rango lo resuelve.
- Incidencias instantáneas (payload inválido, duplicado, conflicto, fuera de orden y retraso) no abren condiciones.
- Persistencia/límites usan eventos causales del registro operativo y no se añaden retroactivamente a datasets.

## `LogicalArtifactRef`

```text
artifact_id: string                         # `<role>:<segment_index de 6 dígitos>`
role: "source_events" | "normalized_ticks" | "market_candles" | "trading_sessions" |
      "contract_offers" | "contract_quotes" | "quality_incidents" | "operational_conditions"
segment_index: NonNegativeInteger
record_count: NonNegativeInteger
logical_content_sha256: Sha256Hex
```

Orden obligatorio de roles: `source_events`, `normalized_ticks`, `market_candles`, `trading_sessions`, `contract_offers`, `contract_quotes`, `quality_incidents`, `operational_conditions`; dentro del rol, `segment_index` asciende de cero sin huecos. Cada rol aparece al menos una vez, salvo los cuatro de los registros de los lotes (`market_candles` a `contract_quotes`), que solo existen, y entonces todos, en un `DatasetManifestCore` 1.1.0. Una secuencia vacía usa un artefacto índice cero, conteo cero, cero bytes y hash `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`.

`source_events` lleva un artefacto por segmento del log. Los roles derivados (`normalized_ticks`, `quality_incidents` y `operational_conditions`) llevan uno con las reglas 1.0.0 y 2.0.0. Con las 3.0.0 y las de los lotes (4.0.0, 4.1.0 y, desde el PR del catálogo de los horarios, 6.0.0), también los roles de sus registros, se dividen en partes de como mucho 5000 registros, en su orden canónico: un rol con *n* registros tiene ⌈*n* / 5000⌉ partes, y al menos una, la vacía si no tiene ninguno ([ADR-0020](adr/0020-datasets-vivos.md) §7). El tamaño lo fija el conjunto de reglas (`derived_part_records`), así que no cambia sin otra versión, y el replay une las partes de cada rol en su orden.

## `StorageObjectRef`

Campos comunes:

```text
artifact_id: string                         # clave de unión, única en el manifiesto
role: LogicalArtifactRef.role | "source_schema" | "quality_profile"
uri: URI absoluta
media_type: string no vacío
compression: "none" | "gzip"
size_bytes: NonNegativeInteger
object_bytes_sha256: Sha256Hex
logical_content_sha256: Sha256Hex
```

Si `compression = gzip` o `media_type = application/vnd.apache.parquet`, requiere `writer_name` y `writer_version`; con `compression = none` y JSON/NDJSON esos campos están prohibidos. Orden: `artifact_id` lexicográfico.

Cada `LogicalArtifactRef.artifact_id` se une con exactamente un `StorageObjectRef` del mismo ID, rol y hash lógico. `source_schema:000000` y `quality_profile:000000` aparecen exactamente una vez. Dos artefactos pueden compartir bytes/URI por deduplicación, pero nunca comparten `artifact_id`.

## `DatasetManifestCore`

Contenido completo de identidad:

```text
schema_version: SchemaVersion
canonicalization_version: "RFC8785"
source: string
source_schema_release: string
source_schema_sha256: Sha256Hex
connector_version: string
normalizer_version: SchemaVersion
quality_rule_version: SchemaVersion
quality_profile_id: string
quality_profile_sha256: Sha256Hex
segment_policy_version: SchemaVersion
source_event_schema_version: SchemaVersion
market_tick_schema_version: SchemaVersion
incident_schema_version: SchemaVersion
condition_event_schema_version: SchemaVersion
symbols: Symbol[]                            # no vacío, único y ordenado
event_time_from_utc: UtcTimestampMs | null
event_time_to_utc: UtcTimestampMs | null
source_event_count: NonNegativeInteger
raw_frame_count: NonNegativeInteger
normalized_tick_count: NonNegativeInteger
incident_count: NonNegativeInteger
condition_event_count: NonNegativeInteger
# solo en la versión 1.1.0, la de un dataset de los lotes, y entonces todos:
market_candle_schema_version: SchemaVersion
trading_session_schema_version: SchemaVersion
contract_offer_schema_version: SchemaVersion
contract_quote_schema_version: SchemaVersion
candle_time_from_utc: UtcTimestampMs | null
candle_time_to_utc: UtcTimestampMs | null
market_candle_count: NonNegativeInteger
trading_session_count: NonNegativeInteger
contract_offer_count: NonNegativeInteger
contract_quote_count: NonNegativeInteger
logical_artifacts: LogicalArtifactRef[]
```

Los conteos coinciden con la suma de artefactos de su rol y `raw_frame_count <= source_event_count`. Si `normalized_tick_count = 0`, ambos tiempos son `null`; de otro modo ambos son no nulos, `from <= to` y representan extremos de ticks normalizados. Lo mismo valen `candle_time_from_utc` y `candle_time_to_utc` con las velas: la apertura de la primera y de la última en su orden canónico.

- **La versión 1.1.0** (desde el PR 5d1 de [ADR-0021](adr/0021-mercados-reales-y-fuentes-de-investigacion.md) §9) es la de un dataset de una secuencia por lotes (ADR-0021 §3), y la 1.0.0 sigue siendo la de la captura en vivo, así que sus `dataset_id` no cambian. Es un cambio aditivo: suma los campos y los roles de los registros de los lotes. Un core 1.1.0 lleva las reglas de los lotes 4.0.0, con su normalizador (`normalizer_version` 4.0.0) y su esquema de incidencias (3.0.0), o, en una historia de ticks, las 4.1.0, con el normalizador 4.1.0 y el esquema 3.1.0 (desde el PR 6b de ADR-0021 §9; la historia de las velas del 6d sigue con las 4.0.0), o, en el perfil v2 de los horarios, las 6.0.0, con el normalizador 6.0.0 y el esquema 3.0.0 (desde el PR del catálogo de los horarios; ADR-0012 §7), y la política de segmentos de los lotes (2.0.0); sus registros, en la versión 1.0.0, y los ticks de la historia, `MarketTick` 1.1.0; `operational_conditions` vacío, porque las reglas de los lotes no derivan condiciones; y, como `symbols`, los de sus registros y sus incidencias.
- **Su esquema de fuente** (`source_schema:000000`) es un objeto con el esquema de respuesta de la release fijada de cada operación que usan las reglas de los lotes (`active_symbols`, `contracts_for`, `proposal`, `ticks_history` y `trading_times`), tal como lo trae la release (`batchSourceSchemaBytes`). Las reglas aplican a `active_symbols` y a `contracts_for` sus relajaciones (`createBatchLogConfig`). Su perfil (`quality_profile:000000`) es el de su secuencia, el de la fila `log_quality_profile` de su log, y las reglas buscan en `trading_times` los símbolos de su `symbols`; el de las cotizaciones no lo tiene.

`dataset_id = "sha256:" + SHA256(JCS(manifest_core))`.

## `DatasetManifest`

```text
schema_version: SchemaVersion
dataset_id: DatasetId
publication_id: UuidV7
state: "published"
published_at_utc: UtcTimestampMs
manifest_core: DatasetManifestCore
storage_objects: StorageObjectRef[]
```

Cada artifact lógico y cada digest de esquema/perfil tiene exactamente un objeto físico correspondiente. Solo existe estado público `published`; el proceso incompleto permanece invisible. La representación almacenada es JCS sin newline.

## `PublishedManifestRecord`

Fila append-only que autentica una instancia física:

```text
schema_version: SchemaVersion
publication_id: UuidV7
dataset_id: DatasetId
manifest_document_sha256: Sha256Hex          # SHA-256 de JCS(DatasetManifest)
manifest_object_uri: URI absoluta
manifest_object_bytes_sha256: Sha256Hex
published_at_utc: UtcTimestampMs
state: "active" | "superseded"
```

En una publicación canónica, hash de documento y bytes coinciden. Relocar o cambiar writer crea otro `publication_id` y record; nunca sobrescribe la instancia anterior bajo el mismo `dataset_id`. Solo un record puede estar `active` por dataset en cada `deployment_environment`.

## `HealthReport`

```text
schema_version: SchemaVersion
source: string
execution_mode: "disabled"
service_health: "starting" | "healthy" | "degraded" | "recovering" | "paused" | "failed"
connection_state: "disconnected" | "connecting" | "connected"
backlog_count: NonNegativeInteger
backlog_bytes: NonNegativeInteger
last_observation_id: UuidV7 | null
last_received_at_utc: UtcTimestampMs | null
last_event_time_utc: UtcTimestampMs | null
last_published_dataset_id: DatasetId | null
open_condition_types: ("connection_lost" | "event_gap_unresolved" |
                       "persistence_unavailable" | "source_limit_exceeded")[]
```

`open_condition_types` se deriva del validador/reducer contextual, es único y ordenado. `healthy` exige conexión `connected`, ninguna condición abierta, último raw durable y backlog bajo límites; un reporte visiblemente contradictorio falla en runtime.

Desde el PR 2 de [ADR-0015](adr/0015-reconexion-recuperacion-y-salud-f1-5.md) §13, `deriveHealthReport` (`packages/domain`) admite tres entradas opcionales: los tipos abiertos del registro operativo, que suma a los derivables, únicos y ordenados; el estado de la conexión observado, que sustituye al del log y, si no es `connected`, nunca deja la salud en `healthy` (con raw durable y el log conectado es una causa más, de mínimo `recovering`; sin raw durable sigue `starting`, y tras un cierre pedido, `paused`, salvo con las reglas 5.0.0 y su continuidad pendiente, que la deja en `recovering`); y una salud mínima, que solo cuenta si es más severa que `healthy`. Sin ellas da lo mismo que antes. `unobservedHealthReport` arma el informe `failed` o `paused` cuando nada de lo observado es fiable: sin conexión, backlog 0 y campos `null`. Desde el PR 5 de [ADR-0017](adr/0017-punto-de-control-de-la-derivacion-en-vivo.md) §11, `deriveLiveHealthReport` da el mismo informe que `deriveHealthReport` desde la vista del estado vivo del log (`liveDerivationView`), con las mismas entradas opcionales y sin derivar el log entero: lo que el informe toma del log (`HealthLogFacts`) es si sigue conectado, el último raw, el último tiempo de evento y lo derivable que sigue abierto. La prueba de equivalencia del dominio compara los dos en cada límite del corpus de ADR-0017 §9.

Desde el PR 6 de ADR-0015 §13, como decide su §8, `pnpm run data:health -- --json` lo emite desde fuera del proceso que ingiere, sin tomar el bloqueo ni escribir nada, y suma a las condiciones derivables del log las del registro operativo ([runbook](../operacion/runbook-ingesta-de-datos.md#salud-de-datos-datahealth), «Salud de datos (`data:health`)»). Con escritor vivo (el que tiene el bloqueo, con el mismo PID que su latido) y un latido reciente, el backlog sale del latido, y la conexión también si el latido es posterior al último evento de conexión del log; con una conexión que no es `connected`, la salud nunca es `healthy`. Sin escritor, la conexión es `disconnected`, el backlog es 0, la salud es como mínimo `paused` y una conexión sin cierre durable se deriva como cerrada con `close_not_recorded`. Un latido de más de 45 000 ms, o un escritor vivo con otro PID, impone como mínimo `paused`. Lo incompatible que se observa (conector, esquema guardado, símbolo o log no derivable) da `failed`, y el almacenamiento no disponible, `paused`.

**Cómo se lee la causa** (precisión de F2.4). El informe no nombra la causa de su salud: la dan los campos que la imponen. Cada condición abierta impone su mínimo (`CONDITION_HEALTH`), la cola sobre su límite impone `paused` y la salud mínima de quien observa la ingesta, como mucho `paused`; lo que no se pudo observar va en las alertas de `data:health`, aparte del informe (`DataHealth`). En `recovering` sin `connection_lost`, la causa sale de la conexión. Si es `connected`, solo queda la continuidad pendiente, que no abre ninguna condición y deja `open_condition_types` vacío, o con un hueco anterior sin resolver: el pendiente 2 de F1.2, que la web resuelve leyendo así la causa ([concepto de interfaz](../diseno/concepto-de-interfaz.md) §10). Si no es `connected`, la ingesta está reconectando, o cerró la conexión a pedido con la continuidad de una reconexión anterior todavía pendiente: el informe no distingue las dos. Un `paused` cuyas condiciones, cola y alertas no llegan a esa gravedad solo lo da la salud mínima de quien observa la ingesta: no hay un escritor vivo, o su latido no es reciente (ADR-0015 §8, reglas 4 y 6). Uno sin ninguna causa también puede venir de un cierre pedido. La prueba de la web (`apps/web/test/salud.test.ts`) compara esa lectura, con la gravedad de cada causa, con `deriveLiveHealthReport` en todas las combinaciones de sus entradas, así que cambiar las causas de la salud en el dominio, o su gravedad, obliga a cambiar también esta lectura.

`persistence_unavailable` y `source_limit_exceeded` son incidencias operativas cuando impiden crear un source event durable; permanecen en el registro operativo PostgreSQL y no se insertan retroactivamente en un dataset publicado. Los artifacts `quality_incidents` y `operational_conditions` del dataset contienen únicamente eventos derivables de sus source events.

## `SourceCatalogSnapshot`

Definido para F1.4b ([ADR-0012](adr/0012-catalogo-y-adaptador-publico-de-deriv.md) §7, `F1-CATALOG-001`) e implementado en `packages/contracts` (`sourceCatalogSnapshotSchema`, con `deriveCatalogContentSha256` y `deriveCatalogSnapshotId`). Es una versión del catálogo oficial de una fuente, derivada de un `RawSourceFrame` durable que trae la respuesta completa. Es inmutable: un catálogo distinto crea otro snapshot.

Hay dos versiones. Desde la precisión del 2026-11-25 de ADR-0012 §7, buoh deriva la 2.0.0, sin `underlying_symbol_type`, que Deriv dejó de mandar el 2026-11-24 (ADR-0012, «Hechos verificados el 2026-11-25»). La 1.0.0, la de antes, lleva ese campo en cada entrada y su normalizador es el 1.0.0; sigue teniendo lector, porque los logs guardan sus documentos hasta que vencen (ADR-0018 §7). El esquema runtime acepta las dos, cada una con sus entradas, y nada vuelve a escribir una 1.0.0.

La 2.0.0 tiene dos normalizadores. El 2.0.0 rechaza un `pip_size` con exponente. El 2.1.0, el de la captura en vivo desde la precisión del 2026-12-28 de ADR-0012 §7, lo guarda como su decimal exacto, porque Deriv manda `1e-05` en lugar de `0.00001` desde el 2026-12-22 (ADR-0012, «Hechos verificados el 2026-12-28»). Es una versión menor del normalizador: con lo que el 2.0.0 acepta da las mismas entradas, y solo acepta además lo que él rechazaba. El snapshot sigue siendo la 2.0.0: sus campos y sus entradas no cambian, y su esquema, también el JSON Schema generado, solo admite un valor más en `catalog_normalizer_version` (de `const` a `enum`). Es una excepción a la regla de la versión menor (ver «Versionado y compatibilidad»). Las reglas de los lotes 4.0.0 y 4.1.0 siguen con el 2.0.0 (ver «Semántica ejecutable de las reglas de los lotes 4.0.0», «Un log»), y las 6.0.0, las del perfil v2 de los horarios, usan el 2.1.0 (ver [«… 6.0.0»](#semántica-ejecutable-de-las-reglas-de-los-lotes-600)).

El JSON Schema generado (`source-catalog-snapshot`) describe la forma. Solo el esquema runtime comprueba el orden y la unicidad de `entries`, que `entry_count` sea su longitud y los dos hashes.

```text
schema_version: "2.0.0"                     # "1.0.0" en los guardados hasta el 2026-11-24
snapshot_id: DerivedEventId
source: string
catalog_format: "deriv_active_symbols"
catalog_normalizer_version: "2.0.0" | "2.1.0"   # "1.0.0" con schema_version "1.0.0"
connector_version: string
source_schema_release: string
source_schema_sha256: Sha256Hex
observation_id: UuidV7
raw_payload_sha256: Sha256Hex
received_at_utc: UtcTimestampMs
entry_count: integer >= 1
content_sha256: Sha256Hex
entries: DerivActiveSymbolEntry[]   # no vacía
```

`DerivActiveSymbolEntry`, con los nombres y valores oficiales sin traducir ni reinterpretar:

```text
underlying_symbol: Symbol
underlying_symbol_name: string
underlying_symbol_type: string     # solo en la 1.0.0, y ahí obligatorio
market: string
submarket: string
subgroup: string
pip_size: DecimalString            # lexema recibido, sin exponente; con el normalizador 2.1.0, el decimal exacto de uno con exponente
exchange_is_open: 0 | 1
is_trading_suspended: 0 | 1
```

- **Procedencia.** `source`, `connector_version`, `observation_id`, `raw_payload_sha256` y `received_at_utc` son los del frame. `source_schema_release` es la release fijada, y `source_schema_sha256`, el SHA-256 del JCS del esquema de respuesta con que se validó: en la 2.0.0, `active_symbols_response.schema.json` sin `underlying_symbol_type` en la lista `required` de las entradas (`relaxCatalogResponseSchema`, ADR-0012 §2), y en la 1.0.0, ese archivo tal cual.
- **Identidad.** `snapshot_id` es `sha256:` + SHA-256 del JCS del snapshot sin `snapshot_id`. `content_sha256` es el hash de secuencia de `entries` (JCS por línea, unidas por `\n`, con newline final), y `entry_count`, su longitud.
- **Orden.** `entries` va ordenada por `underlying_symbol` en unidades UTF-16 y no repite códigos.
- **Campos fuera.** `trade_count` no entra: es un contador que cambió en todas las entradas entre dos consultas separadas por 8 s (ADR-0012), y con él cada consulta sería una versión. En la 2.0.0, `underlying_symbol_type` tampoco, aunque llegue: así, que Deriv lo mande o no, no crea versiones. El raw lo conserva.
- **Dos `pip_size`.** El `pip_size` del catálogo es la variación mínima que publica Deriv (por ejemplo `0.01`). No es el de `MarketTick`, que cuenta decimales.
- **Versiones.**
  - Un índice PostgreSQL append-only asigna versiones contiguas desde 1 por `source + catalog_format`.
  - Un snapshot se guarda solo si su `content_sha256` difiere del de la última versión; volver a un contenido anterior también crea versión. En un log cuya última versión es una 1.0.0, el primer snapshot 2.0.0 crea versión aunque Deriv mande el mismo catálogo, porque sus entradas ya no llevan `underlying_symbol_type`.
  - La versión la pone el índice y no forma parte del snapshot.
  - El documento es el JCS del snapshot, sin newline, en el almacenamiento de objetos con clave por contenido.
  - Implementado desde el PR 6 de F1.4b en la tabla `source_catalog_versions` (migración `0003`, `PostgresCatalogStore` en el worker).
- **Respuesta inválida.** Una respuesta que falla una de estas comprobaciones no crea versión, y el último snapshot válido sigue vigente. Se comprueban en este orden, y la primera que falla da el motivo:
  1. trae un objeto `error`, como en las reglas 2.0.0: `source_error_response`;
  2. no cumple el esquema fijado, en la 2.0.0 sin exigir `underlying_symbol_type`: `schema_validation_failed`;
  3. la lista falta, no es una lista o está vacía: `catalog_empty`;
  4. un `pip_size` trae exponente con el normalizador 2.0.0, o, con el 2.1.0, un exponente de más de 20 en valor absoluto: `catalog_exponent_not_supported`;
  5. una entrada no cumple este contrato, por ejemplo un código vacío: `catalog_entry_invalid`;
  6. un código se repite: `catalog_duplicate_symbol`.

  Quien pidió el catálogo registra la incidencia de [respuestas pedidas](#incidencias-de-respuestas-pedidas) con ese motivo.
- **Conversión.** `deriveCatalogSnapshot` (`packages/domain`) aplica las seis comprobaciones a un frame durable y, si pasan, arma el snapshot 2.0.0 con el normalizador que se le pide, el 2.0.0 si no se dice: proyecta los ocho campos de la 2.0.0, ordena las entradas y calcula los hashes con las funciones del contrato. Con el 2.1.0, un `pip_size` con exponente se convierte desde su lexema con dígitos, sin pasar por un número binario (`exactDecimalOfLexeme`): `1e-05` da `0.00001`, sin ceros de más a la izquierda ni a la derecha de la fracción. Así, una entrada con `1e-05` da el mismo `content_sha256` que con el `0.00001` de antes del 2026-12-22, aunque el `snapshot_id` cambia, porque el normalizador forma parte del snapshot. Es pura, así que el snapshot o la incidencia se pueden volver a derivar del frame. El frame tiene que ser JSON: quien lo correlaciona tiene que leerlo con el mismo lector estricto (`parseJsonPreservingNumbers`), así que un frame que no lo es, o que repite una clave, nunca llega a la conversión, y ya deja la incidencia `payload_not_json` de las reglas 2.0.0. Si llegara, la conversión lanza un error.
- **Estado de mercado.** `exchange_is_open` e `is_trading_suspended` siguen el horario de cada mercado, así que habrá una versión nueva cuando un mercado abra, cierre o se suspenda.

## Registros de los lotes

Los fija [ADR-0021](adr/0021-mercados-reales-y-fuentes-de-investigacion.md) §4, con la precisión de [ADR-0024](adr/0024-semantica-del-backtest.md) §4, y están en `packages/contracts` desde el PR 4b de ADR-0021 §9: `MarketCandle`, `TradingSession`, `ContractOffer` y `ContractQuote`, todos 1.0.0. Salen de las respuestas que piden los lotes con el conector `deriv-options-lotes-1.0.0` (ADR-0021 §3). Las reglas que derivan los horarios, los contratos y las cotizaciones llegaron con el PR 4c ([reglas de los lotes 4.0.0](#semántica-ejecutable-de-las-reglas-de-los-lotes-400)); las de las velas, los ticks de la historia y la clasificación de un log, con el PR 4d, y el paso que pide las respuestas, con el PR 5. Hasta entonces, nadie los produce.

- **Procedencia.** Los cuatro llevan la de `MarketTick`: `observation_id`, `source`, `connector_version`, `received_at_utc` y `raw_payload_sha256` son los del `RawSourceFrame` de la respuesta, así que los registros de un mismo frame comparten su `observation_id`. Desde cuándo vale cada uno lo fijan ADR-0024 §4, en un backtest, también antes del paso de los lotes, y ADR-0026 §3, en `shadow`.
- **Importes y precios.** Son `DecimalString`, del lexema recibido o en decimal exacto, nunca con la aritmética binaria de `JSON.parse`, como `quote_decimal`. Ninguno entra en Git (ADR-0021 §7).
- **Lo medido.** La forma de las respuestas se midió el 2026-11-25 en el canal público de Deriv, sin cuenta y sin guardar precios, con los esquemas de la release fijada (`DERIV_BATCH_OPERATIONS`). Las horas y los tipos de contrato de abajo salen de esa medición.
- **JSON Schema y runtime.** El JSON Schema generado de cada uno describe su forma. Solo el esquema runtime comprueba los decimales, el orden, las huellas y las relaciones entre campos.

### `MarketCandle`

```text
schema_version: "1.0.0"
observation_id: UuidV7
source: string
connector_version: string
symbol: Symbol
open_time_utc: UtcTimestampMs              # `epoch` de Deriv: el principio del minuto
granularity_seconds: 60
open_decimal: DecimalString
high_decimal: DecimalString
low_decimal: DecimalString
close_decimal: DecimalString
pip_size: entero 0..18
received_at_utc: UtcTimestampMs
raw_payload_sha256: Sha256Hex
candle_fingerprint_sha256: Sha256Hex
quality_flags: QualityIncidentType[]
```

- **Qué es.** Una vela de 1 minuto que calcula Deriv, de `ticks_history` con `style: "candles"` y `granularity: 60`. Nunca se mezcla con las que buoh arma con sus ticks, y una estrategia declara cuáles usa (ADR-0021 §4; ADR-0022 §2).
- **Su intervalo** va de `open_time_utc`, incluido, a `open_time_utc` más `granularity_seconds`, sin incluir. Ese fin es su instante en el backtest (ADR-0024 §4). El 2026-11-25, el `epoch` de cada vela fue un múltiplo de 60 s y el principio de su minuto. Deriv no da velas sin ticks: el oro no tuvo ninguna de 22:00 a 23:00 UTC del 2026-11-24, su cierre diario, ni el sábado 2026-11-21.
- **Solo velas terminadas al recibirse.** Con `end: "latest"`, Deriv da también la vela del minuto en curso. El contrato rechaza una vela cuyo fin es posterior a su `received_at_utc`, que según el reloj de buoh todavía no había terminado. No garantiza que Deriv la hubiera cerrado: una vela calculada justo antes del fin de su minuto y recibida justo después, o con los relojes de Deriv y de buoh desfasados, pasa. Las reglas de los lotes dejan fuera la última vela de una página si su minuto no había terminado al recibirse, sin incidencia.
- **Granularidad.** Solo 60 s, la que piden los lotes (ADR-0021 §3). Otra es otra versión.
- **Decimales.** Cada precio lleva exactamente `pip_size` decimales, el `pip_size` de la respuesta, como `quote_decimal`. El máximo no es menor que la apertura ni que el cierre, y el mínimo no es mayor que ninguno de los dos.
- **Huella.** `candle_fingerprint_sha256` es el SHA-256 del JCS de `close_decimal`, `granularity_seconds`, `high_decimal`, `low_decimal`, `open_decimal`, `open_time_utc`, `pip_size`, `source` y `symbol`. No incluye la observación ni la recepción, así que la misma vela en dos páginas tiene la misma huella, como un tick repetido.
- `quality_flags` es único y ordenado, como en `MarketTick`.

### `TradingSession`

```text
schema_version: "1.0.0"
observation_id: UuidV7
source: string
connector_version: string
symbol: Symbol
trading_date: "AAAA-MM-DD"                  # el día UTC pedido
intervals: TradingInterval[]                # vacía: ese día no cotiza
received_at_utc: UtcTimestampMs
raw_payload_sha256: Sha256Hex
```

`TradingInterval`:

```text
opens_at_utc: UtcTimestampMs
closes_at_utc: UtcTimestampMs
```

- **Qué es.** El horario de un símbolo en un día UTC, de una respuesta de `trading_times` para ese día. Un frame da como mucho un `TradingSession` por cada símbolo que pide el perfil (ver «Semántica ejecutable de las reglas de los lotes 4.0.0»). Un horario es de un día: vale el último recibido para ese día (ADR-0024 §4).
- **Los intervalos.** Cada uno cotiza desde `opens_at_utc`, incluido, hasta `closes_at_utc`, sin incluir. Van en orden, sin solaparse ni tocarse, entre las 00:00 de `trading_date` y las 00:00 del día siguiente.
- **Desde Deriv.** `times.open` y `times.close` son listas paralelas de horas `HH:MM:SS` en UTC, y un día sin cotización trae `--` en las dos. Un cierre `23:59:59` es el fin del día, y el contrato lo guarda como las 00:00:00.000 del día siguiente. El 2026-11-24, el oro dio ticks a las 23:59:59 y a las 00:00:00, y R_100 a las 23:59:58 y a las 00:00:00: la sesión sigue al día siguiente, y con un fin a las 23:59:59 el último segundo de cada día parecería cerrado. Los demás cierres son la hora misma: ese día, el último tick del oro antes de su cierre de las 22:00:00 fue de las 21:59:59, y el primero después de su apertura de las 23:00:00, de las 23:00:01. `settlement`, `trading_days` y los avisos de `events` no entran; los conserva el raw.
- **Ejemplos del 2026-11-25.** El oro cotiza ese día de 00:00 a 22:00 y de 23:00 a 00:00; el 2026-11-26, de 00:00 a 16:30, por un cierre anticipado; y el sábado 2026-11-28, nada. R_100, Bitcoin y Ethereum, el día entero los siete días. El `trading_times` de un día de hace un año respondió con la misma forma.

### `ContractOffer`

```text
schema_version: "1.0.0"
observation_id: UuidV7
source: string
connector_version: string
symbol: Symbol
offers: ContractTypeOffer[]                 # vacía si no ofrece ninguno de los cuatro
received_at_utc: UtcTimestampMs
raw_payload_sha256: Sha256Hex
```

`ContractTypeOffer`, de una de dos formas, con los nombres de Deriv:

```text
contract_category: "callput"
contract_type: "CALL" | "PUT"
expiry_type: "tick" | "intraday" | "daily"
min_contract_duration: ContractDuration
max_contract_duration: ContractDuration

contract_category: "multiplier"
contract_type: "MULTUP" | "MULTDOWN"
expiry_type: "no_expiry"
```

`ContractDuration`, con los nombres de `proposal`:

```text
duration: entero 1..99999999
duration_unit: "t" | "s" | "m" | "h" | "d"
```

- **Qué es.** De una respuesta de `contracts_for` de un símbolo, cuáles de los cuatro tipos que usa buoh ofrece ese mercado (ADR-0022 §5) y, en sube/baja, la duración mínima y la máxima de cada vencimiento. Los demás tipos y las barreras no entran; los conserva el raw.
- **Duraciones.** Deriv las da como texto, como `5m`, `1d` o `10t`, y el contrato las guarda con su número y su unidad. El vencimiento `tick` va en ticks (`t`), y `intraday` y `daily`, en tiempo. La mínima no pasa de la máxima.
- **Sin multiplicadores.** `contracts_for` publica `multiplier_range`, pero el 2026-11-25, sin cuenta, `proposal` aceptó otros en los siete mercados reales, y solo en R_100 coincidieron (ADR-0021 §3). El contrato no los guarda, para que nadie los tome por los que se aceptan. Qué multiplicadores se ofrecen lo dicen las cotizaciones (ADR-0024 §4). Las duraciones de sube/baja sí coincidieron con las que aceptó `proposal`.
- **Orden.** `offers` va ordenada por `contract_type` y `expiry_type`, en unidades UTF-16, sin repetir la pareja. El 2026-11-25, `contracts_for` trajo como mucho una entrada de `CALL` y una de `PUT` por vencimiento en los ocho mercados: la de `tick` y la de `intraday`, con la barrera relativa del sube/baja, y la de `daily`, con una absoluta (la clase de la barrera se miró en R_100 y en el oro). Con dos del mismo tipo y vencimiento, las reglas no dan registro (`contracts_for_duplicate_entry`).

### `ContractQuote`

```text
schema_version: "1.0.0"
observation_id: UuidV7
source: string
connector_version: string
symbol: Symbol
currency: "USD"
stake_decimal: DecimalString                # `amount`, con `basis: "stake"`
quoted_at_utc: UtcTimestampMs               # `spot_time`
ask_price_decimal: DecimalString
received_at_utc: UtcTimestampMs
raw_payload_sha256: Sha256Hex
# y, según contract_category:
contract_category: "callput"
contract_type: "CALL" | "PUT"
duration: ContractDuration
payout_decimal: DecimalString

contract_category: "multiplier"
contract_type: "MULTUP" | "MULTDOWN"
multiplier_decimal: DecimalString
commission_decimal: DecimalString
```

- **Qué es.** Lo que Deriv ofrecía por un contrato en un instante, de una respuesta de `proposal` sin cuenta y sin suscripción: un registro por respuesta. El contrato pedido (el símbolo, el tipo, la apuesta, la moneda y la duración o el multiplicador) sale de `echo_req`, que Deriv devuelve en la misma respuesta, y lo cotizado, de `proposal`.
- **Sin cotización.** Una respuesta con `error`, como un multiplicador que no acepta (`ContractBuyValidationError`) o una duración que no ofrece (`TradingDurationNotAllowed`), no da registro. Las reglas de los lotes la registran como incidencia: el rechazo de un multiplicador, como `contract_rejected`, con el contrato pedido, y los demás errores, como `invalid_source_frame`.
- **La hora.** `quoted_at_utc` es `spot_time`, la del tick con que Deriv cotizó. `date_start` no entra: el 2026-11-25 coincidió con `spot_time` en ocho de las nueve respuestas medidas, y la otra fue un sube/baja de 5 ticks de R_100.
- **Lo que usa el backtest** (ADR-0022 §5 y ADR-0024 §6). En un sube/baja, `payout_decimal`. En un multiplicador, `commission_decimal`, que dividida por la apuesta por el multiplicador da la comisión como fracción de la exposición. Es un importe en la moneda, aunque el esquema de la release describa `commission` como un porcentaje: el 2026-11-25, en R_100 y en el oro, salió de 2 a 2,03 veces mayor al doblar la apuesta, y en la proporción del multiplicador al pasarlo de 100 a 200 en R_100 (2,03 veces) y de 100 a 500 en el oro (5 veces). `ask_price_decimal` es el precio del contrato, y con `basis: "stake"` fue la apuesta en las cuatro respuestas medidas. Deriv manda también `payout` en un multiplicador, sin sentido sin vencimiento, y no entra; tampoco `spot`, `longcode`, `id`, los límites ni las barreras, que conserva el raw.
- **Importes.** Sin signo; la apuesta y el multiplicador, mayores que cero. El esquema de Deriv admite `commission: null`, y el contrato no: una respuesta así da `proposal_inconsistent`.

## Replay de dataset

`pnpm run data:replay -- --dataset <id>` ejecuta por defecto **recomputación**, sin red:

1. resolver el `PublishedManifestRecord` activo y verificar el documento canónico;
2. validar hashes físicos y decodificar objetos;
3. reconstruir hashes lógicos y validar `DatasetManifestCore`;
4. tomar únicamente source events, esquema de fuente, perfil y versiones como inputs;
5. regenerar ticks, incidencias derivables y `OperationalConditionEvent` derivables;
6. ordenar/canonicalizar resultados y comparar hashes, conteos, core y `dataset_id`.

`--verify-only` termina después del paso 3 y demuestra integridad, no corrección del normalizador. Desde el PR 5d1 de [ADR-0021](adr/0021-mercados-reales-y-fuentes-de-investigacion.md) §9, un dataset de los lotes (`DatasetManifestCore` 1.1.0) se valida igual, con sus registros y su coherencia, y se recomputa con las reglas de los lotes que declara (`buildBatchDatasetPublication`), desde sus source events, su esquema de fuente y su perfil. En los dos modos, un core 1.1.0 tiene que declarar las reglas 4.0.0, desde el PR 6b las 4.1.0 o, desde el PR del catálogo de los horarios, las 6.0.0, y un core 1.0.0 no puede declararlas; las 4.0.0 y las 6.0.0 atan su esquema de incidencias al 3.0.0, y las 4.1.0, al 3.1.0. La recomputación pide además el normalizador de esas reglas y la política de segmentos 2.0.0. Desde F1.3a lo implementa [`apps/market-data-worker`](../../apps/market-data-worker/); informe JSON y códigos de salida en el [runbook](../operacion/runbook-ingesta-de-datos.md#entorno-local-y-replay-f13). Incidencias operativas `persistence_unavailable` y `source_limit_exceeded` fuera de un dataset no se recomputan; se validan en pruebas fail-closed mediante sus causas inyectadas. Un replay nunca contacta a Deriv ni usa reloj/IDs nuevos.

## Reglas de calidad v1

- `duplicate_exact`: fingerprint igual a observación previa del dataset.
- `source_time_conflict`: igual `source + symbol + event_time_utc` y fingerprint distinto.
- `out_of_order`: evento anterior al high-watermark persistido del símbolo.
- `delivery_delayed`: recepción menos evento supera el perfil.
- `invalid_source_frame`: payload no satisface esquema/adaptador fijado.
- `connection_lost`: `ConnectionClosed.closure_type` es `remote`, `transport_error` o `timeout`; `requested` no crea incidencia.
- `event_gap_unresolved`: el perfil exige revisar continuidad y la recuperación no la demuestra.
- `persistence_unavailable`: durabilidad requerida no puede confirmarse.
- `source_limit_exceeded`: entrada excede el valor y unidad fijados para su recurso.

El perfil sintético v1 usa 2000 ms para retraso y separación tras reconexión. Ningún símbolo real hereda estos valores.

### Semántica ejecutable de reglas 1.0.0

Desde F1.2, [`packages/domain`](../../packages/domain/) implementa estas reglas como funciones puras sobre source events en orden de observación; el vector v1 fija su resultado. Precisiones que el vector determina o que el código necesita para no elegir silenciosamente:

| `incident_type` | `severity` | `observed_ref` / `observed_at_utc` | `related_refs` | Flag en tick |
|---|---|---|---|---|
| `invalid_source_frame` | `error` | raw / recepción | `[]` | no hay tick |
| `duplicate_exact` | `warning` | raw / recepción | primera observación con el mismo fingerprint | el duplicado |
| `source_time_conflict` | `error` | raw / recepción | primera observación de ese `source + symbol + event_time_utc` | el conflictivo |
| `out_of_order` | `warning` | raw / recepción | observación que fijó el high-watermark | el atrasado |
| `delivery_delayed` | `warning` | raw / recepción | `[]` | el retrasado |
| `connection_lost` | `warning` | `ConnectionClosed` / cierre | `[]` | — |
| `event_gap_unresolved` | `error` | `HistoryRecoveryResult` / resultado | tick previo y tick posterior que delimitan el rango, entre los ya observados | el tick posterior |

- Conflicto se evalúa contra la primera observación del instante; una observación idéntica a esa es solo duplicado.
- El high-watermark avanza solo con un tiempo estrictamente mayor; igual tiempo no es fuera de orden.
- Límites del hueco: el tick de mayor tiempo anterior a `from_event_time_utc` y el de menor tiempo posterior a `to_event_time_utc`; empates, la primera observación.
- `partial` y `unavailable` crean incidencia; abren condición solo si la clave no está abierta. `complete` resuelve una clave abierta con `resolution_reason = history_recovered`; la reconexión usa `connection_reestablished`. Ambas resoluciones citan el evento fuente y la apertura.
- Un frame inválido se atribuye al `tick.symbol` del payload si es un símbolo permitido; si no, al único símbolo del perfil. Con varios símbolos permitidos y sin atribución posible, la derivación aborta.
- `evidence.reason` de `invalid_source_frame` en normalizador 1.0.0: `payload_not_json` (incluye claves duplicadas y JSON no estricto), `schema_validation_failed`, `symbol_not_allowed`, `event_time_out_of_range`, `quote_exponent_not_supported` y `quote_precision_exceeds_pip_size`.
- `quote_decimal` sale del lexema numérico del payload: completar con ceros hasta `pip_size` es exacto; más decimales o exponente invalidan el frame en lugar de redondear.
- `symbols` del manifiesto es la unión ordenada de símbolos de ticks, incidencias, recuperaciones y `affected_symbols`.
- Continuidad tras `ConnectionClosed` no solicitado (`gap_detection = after_reconnection`): cada símbolo afectado con high-watermark queda pendiente desde ese high-watermark (inicio del hueco). Decide solo el primer tick estrictamente posterior al high-watermark vigente en el último cierre; uno igual o anterior no informa sobre el intervalo. Si su separación respecto del inicio no supera `maximum_event_gap_ms` y el hueco no se había declarado excedido, demuestra continuidad; si no, el hueco queda excedido y ese tick fija su fin. Un nuevo cierre de un símbolo pendiente conserva inicio y estado excedido y espera un nuevo fin, de modo que una sola recuperación debe cubrirlos todos. Solo decide un `HistoryRecoveryResult` del símbolo registrado después de fijado el fin y cuyo rango cubra desde el inicio + 1 ms hasta el fin − 1 ms (`complete` la demuestra; `partial`/`unavailable` crean `event_gap_unresolved`); uno anterior o que no cubre no decide y la salud permanece `recovering`. Pendiente no crea incidencia: la recuperación la solicita el worker (F1.5).
- Salud derivada: cada causa impone un mínimo y gana el más severo: `connection_lost` → `recovering`, continuidad pendiente → `recovering`, `event_gap_unresolved` → `degraded`, `persistence_unavailable`, `source_limit_exceeded` o cola sobre su límite → `paused`. Sin causas: `starting` sin raw durable, `paused` si la última conexión se cerró a petición, `healthy` en otro caso. `last_event_time_utc` es el extremo final de los ticks canónicos. F1.2 solo recibe condiciones derivables del dataset; desde F1.5, `deriveHealthReport` suma las del registro operativo y la salud mínima cuando se le pasan, y una conexión observada que no es `connected`, con raw durable y el log conectado, es otra causa → `recovering` ([ADR-0015](adr/0015-reconexion-recuperacion-y-salud-f1-5.md) §8).
- Source events con `schema_version` distinta de la implementada abortan la derivación; no se migran.
- `persistence_unavailable` y `source_limit_exceeded` no se derivan de un dataset: F1.2 fija su resultado fail-closed y su evidencia; su registro operativo se define en la sección siguiente.

### Semántica ejecutable de reglas 2.0.0

Decididas por el propietario antes de F1.4 para fuentes que mezclan varios tipos de mensaje en la misma conexión, como Deriv. El perfil de calidad elige el conjunto de reglas con `quality_rule_version`. Cada conjunto fija su normalizador y el esquema de incidencias que emite. Son versiones mayores porque cambian el resultado de entradas que 1.0.0 ya define:

| `quality_rule_version` | `normalizer_version` | `incident_schema_version` | Uso |
|---|---|---|---|
| `1.0.0` | `1.0.0` | `1.0.0` | vectores sintéticos v1 |
| `2.0.0` | `2.0.0` | `2.0.0` | Deriv y fuentes con varios tipos de mensaje |
| `3.0.0` | `3.0.0` | `2.0.0` | los datasets vivos de Deriv: las 2.0.0 más los ticks de la historia y los artefactos por partes (ver «Semántica ejecutable de reglas 3.0.0») |
| `5.0.0` | `5.0.0` | `2.0.0` | los datasets vivos de Deriv desde el perfil v2: las 3.0.0 más la continuidad pendiente tras un cierre pedido (ver «Semántica ejecutable de reglas 5.0.0») |

Las reglas 2.0.0 son las 1.0.0 con estas diferencias:

- **Perfil.** El perfil 2.0.0 declara en `non_tick_msg_types` (no vacío, único, ordenado, sin textos vacíos ni `tick`) los tipos de respuesta de la fuente que no son ticks, por ejemplo `ping` o `active_symbols`. El perfil 1.0.0 no puede declararlo.
- **Mensajes que no son ticks.** Un frame JSON cuyo `msg_type` está en `non_tick_msg_types` se conserva raw en el log como cualquier frame, pero no produce tick ni incidencia; su significado lo procesa quien lo pidió. Eso incluye un objeto `error` en esa respuesta: quien la pidió debe comprobarlo y registrarlo, porque las reglas de calidad no lo hacen. Cualquier otro mensaje, con un `msg_type` no declarado, vacío, de otro tipo o ausente, sigue siendo candidato a tick: si no cumple el esquema de fuente, es `invalid_source_frame`.
- **Errores de la fuente.** Un frame no declarado como respuesta que contiene un objeto `error` es `invalid_source_frame` con motivo `source_error_response`.
- **Atribución.** El símbolo de un frame inválido se toma, en este orden, de `tick.symbol` si está permitido, de `echo_req.ticks` (la copia de la petición que devuelve la fuente) si está permitido, o del único símbolo del perfil. Sin atribución posible, la incidencia lleva `symbol = null` y la derivación continúa, en lugar de abortar como en 1.0.0.
- **Esquema de incidencias 2.0.0.** La única diferencia con 1.0.0 es que admite `symbol = null` en `invalid_source_frame`. Las incidencias 1.0.0 siguen exigiendo símbolo, y una versión distinta de 1.0.0 y 2.0.0 se rechaza.
- **Publicación.** Un dataset cuyos frames no permiten atribuir ningún símbolo no es publicable, porque `symbols` del manifiesto no puede quedar vacío.

Cada registro de un dataset declara la misma versión de contrato que su manifiesto, y cada incidencia sus mismas reglas; `validateDatasetConsistency` lo exige (`DATASET_VERSION_MISMATCH`). El replay en `--verify-only` acepta solo esquemas de incidencias con lector y coherentes con las reglas declaradas cuando esas reglas están implementadas; la recomputación exige además un conjunto de reglas implementado.

Aplicadas a los source events del vector v1, las reglas 2.0.0 dan los mismos ticks y las mismas incidencias y condiciones, salvo sus campos de versión e IDs derivados. El vector v1 sigue fijado a 1.0.0, y el replay conserva lector y recomputación para ambos conjuntos.

### Semántica ejecutable de reglas 3.0.0

Desde F2.5 ([ADR-0020](adr/0020-datasets-vivos.md) §2, §3 y §7), para publicar los datasets vivos de Deriv. Son las reglas 2.0.0 con dos diferencias, y con las demás entradas dan lo mismo que ellas. Son mayores porque cambian el resultado de entradas que 2.0.0 ya define: una respuesta `history` deja de producir solo raw, y un rol derivado con más de 5000 registros deja de ser un solo artefacto.

- **Perfil.** Como el 2.0.0, declara `non_tick_msg_types`, y tiene que incluir `history`: los ticks de la historia salen de esas respuestas, que así no son candidatas a tick. Crear un perfil 3.0.0 sin `history` falla. Un perfil de medición sigue usando las reglas 2.0.0 (ver «Perfil de medición»).
- **Ticks de la historia.** Un `HistoryRecoveryResult` `complete` que resuelve la continuidad pendiente de su símbolo en la misma derivación, con el rango exacto de ese hueco (`from_event_time_utc` = inicio + 1 ms y `to_event_time_utc` = fin − 1 ms, el de `pendingGaps`), convierte en `MarketTick` los ticks de su historia. Un resultado `partial` o `unavailable`, uno `complete` sin continuidad pendiente, como el de un hueco que empezó antes del primer segmento del dataset, y uno con un rango mayor que el del hueco no dan ticks: sus páginas siguen solo en el raw.
- **Qué páginas.** Las del último intento de la sesión, que correlaciona cada respuesta por su `req_id`, un número entero positivo que asigna creciente en cada conexión: los frames `history` de la misma conexión, posteriores al resultado anterior de esa conexión, cuya petición (`echo_req.ticks_history`) es el símbolo del resultado y cuyo `req_id` es igual o mayor que el de la página de mayor `req_id` cuya petición termina en E (`echo_req.end`, como entero, número o texto). Una respuesta con el `req_id` en texto, 0 o sin él no es una página. Las páginas de otra conexión, como las de una recuperación que se abandonó al perderse la conexión, no cuentan, aunque repitan los `req_id`, que vuelven a empezar en cada conexión con Deriv. Desde el corte semanal sin cerrar la conexión (ADR-0031 §5, PR 2b1), la primera conexión de un log puede seguir el mismo socket que la última del log anterior: sus `req_id` siguen creciendo desde los de esa conexión, así que no empiezan en 1, y una respuesta tardía a una petición del log anterior que llega a esta conexión tiene un `req_id` menor que los suyos y no cuenta. S y E son los segundos de los extremos: S = `from_event_time_utc` − 1 ms y E = `to_event_time_utc` + 1 ms. Así no cuenta la respuesta tardía de un intento anterior.
- **Qué ticks.** Los de esas páginas con un tiempo estrictamente entre S y E. Cada página pasa las comprobaciones de ADR-0015 §4 que no necesitan el esquema de respuesta (`readHistoryTicks`, en `packages/domain`): `history.times`, `history.prices` y `pip_size`; `pip_size` de valor entero de 0 a 18, también con una fracción de ceros (`2.0`); las dos listas de la misma longitud; tiempos enteros estrictamente crecientes dentro de lo que pidió la página; y precios que acepta la regla de `quote_decimal` con ese `pip_size`. Si una página no las pasa, o los tiempos distintos no suman `recovered_event_count`, la derivación aborta: la sesión ya comprobó esas mismas páginas.
- **Sus campos.** `origin: "history_recovery"`; `observation_id`, `raw_payload_sha256`, `received_at_utc`, `source` y `connector_version` del frame; `event_time_utc`, su segundo en UTC con milisegundos; `pip_size`, el de la página; y `quote_decimal`, el lexema de su precio con ese `pip_size`.
- **Sus reglas.** Entran en la derivación en la posición de su resultado, en orden de tiempo, con `duplicate_exact` y `source_time_conflict` contra todos los ticks anteriores, del flujo y de la historia; y un tick posterior, de cualquiera de los dos, se compara también con ellos. No mueven el high-watermark, no deciden la continuidad, no se evalúan con `out_of_order` ni con `delivery_delayed`, y no son extremos de un hueco. Las marcas van con cada tick, por su `observation_id` y su `event_time_utc`; en sus incidencias, `observed_ref` y `related_refs` citan el frame, y la evidencia dice qué tick.
- **Partes.** Los roles derivados se dividen en partes de 5000 registros (ver `LogicalArtifactRef`).
- **El estado vivo.** El pliegue de [ADR-0017](adr/0017-punto-de-control-de-la-derivacion-en-vivo.md) §3 no produce ticks ni artefactos, así que da lo mismo con las reglas 2.0.0 y 3.0.0 para un mismo perfil de umbrales. Desde el PR 5 de ADR-0020 §13, el estado vivo de un log con `log_quality_profile` se deriva con el perfil de publicación, de reglas 3.0.0 (§4). La prueba del vector, que trae ticks de la historia, compara el pliegue con `deriveMarketData` en cada límite de segmento (huecos pendientes, tipos abiertos y continuidad pendiente) y, en cada evento, retoma el pliegue desde su punto de control pasado por el contrato y por JSON y lo compara con el del log entero.

Implementado en `packages/domain` (`RULE_SETS['3.0.0']`, `deriveMarketData`, `historyTicksOf`, `readHistoryTicks` y `buildDatasetPublication`). Su vector está en `packages/domain/test/rules-3-0-0.test.ts` (ver «Oráculo inicial»).

### Semántica ejecutable de reglas 5.0.0

Desde el PR 2a de [ADR-0031](adr/0031-historia-de-las-paradas-previstas.md) (§2), para recuperar los ticks de una parada prevista: un despliegue, un reinicio del VPS, una parada a mano. Son las reglas 3.0.0 con una diferencia, y con las demás entradas dan lo mismo que ellas. Son mayores porque cambian el resultado de una entrada que 3.0.0 ya define. Normalizador 5.0.0 y esquema de incidencias 2.0.0, porque no hay incidencias nuevas. El número sigue a las reglas de los lotes 4.1.0 (ver «Versionado y compatibilidad»). Desde el PR 2b2 de ADR-0031, las usan los logs con el perfil v2 (ADR-0031 §3).

- **El cierre pedido.** Un `ConnectionClosed` `requested` deja pendiente la continuidad de cada uno de sus `affected_symbols`, desde su high-watermark, como uno no pedido (ver «Continuidad tras ConnectionClosed no solicitado» en las reglas 1.0.0), pero no crea `connection_lost` ni abre su condición: una parada prevista no es una pérdida de la conexión. Un cierre pedido con `affected_symbols` vacío, como el del mercado cerrado, no deja nada pendiente. Un símbolo sin high-watermark en el log tampoco.
- **Lo demás, igual.** La continuidad pendiente la demuestra un primer tick posterior cuya separación del high-watermark no supera `maximum_event_gap_ms`, o la decide un `HistoryRecoveryResult` del rango exacto, con las reglas de las 3.0.0: un `complete` convierte en `MarketTick` los ticks de su historia, y un `partial` o un `unavailable` deja `event_gap_unresolved`, que un reintento de [ADR-0029](adr/0029-reintento-de-los-huecos-de-la-captura.md) con el mismo rango resuelve.
- **La salud.** Desde el cierre hasta el resultado, la continuidad pendiente deja la salud en `recovering` (ver «Salud derivada» en las reglas 1.0.0), en lugar de `paused` hasta la conexión siguiente (ver `HealthReport`).
- **El pliegue y la vista.** El pliegue del estado vivo ([ADR-0017](adr/0017-punto-de-control-de-la-derivacion-en-vivo.md) §3) y la vista de cada instante (`DataViewEvent`, [ADR-0024](adr/0024-semantica-del-backtest.md) §2) aplican la misma regla con el perfil de cada log: tras un cierre pedido, la vista retiene los ticks del flujo hasta el resultado de la historia, como tras uno no pedido. Para un log de reglas 3.0.0 dan exactamente lo mismo que antes, así que ni el estado vivo ni la vista cambian de versión. El punto de control lleva `quality_rule_version` en sus versiones.
- **Los perfiles.** `deriv_options-publication-v2-<símbolo>`, de R_100 y del oro, es el v1 de cada uno con `quality_rule_version` `5.0.0` y los mismos umbrales (ADR-0031 §3; `derivPublicationQualityProfile` en `apps/market-data-worker`). El v1 y el v2 de un mismo símbolo son equivalentes para las estrategias (ADR-0031 §6): el anfitrión los da por equivalentes, y el backtest y las series del motor aceptan logs de los dos en una serie. Los compara por su id y el SHA-256 de su JCS, con la tabla `EQUIVALENT_PUBLICATION_PROFILES` de `packages/strategy-sdk`, la misma que en `research/python/buoh_research/host.py`; [`test-vectors/strategy-host/v1/profiles.json`](../../test-vectors/strategy-host/v1/profiles.json) fija las dos.

Implementado en `packages/domain` (`RULE_SETS['5.0.0']`, `applyConnectionClosed`, el pliegue y `DataView`). Su vector está en `packages/domain/test/rules-5-0-0.test.ts` (ver «Oráculo inicial»).

### Semántica ejecutable de las reglas de los lotes 4.0.0

Desde el PR 4c de [ADR-0021](adr/0021-mercados-reales-y-fuentes-de-investigacion.md) §9, para las secuencias por lotes de ADR-0021 §3. Son un conjunto propio, no la versión siguiente de las reglas en vivo: el número sigue la serie para que una `quality_rule_version` nombre un solo conjunto, y `RULE_SETS` no lo tiene, así que un perfil en vivo no lo puede pedir. Sus incidencias usan el esquema 3.0.0. El PR 4c trajo las de `trading_times`, `contracts_for` y `proposal`, y el 4d, las de las velas y los ticks de la historia, con sus repetidos entre páginas, y la clasificación de los frames de un log. El 5d1 trae las velas que faltan dentro del horario de su mercado (ADR-0021 §4; ADR-0024 §5), sin umbral: cada minuto que falta cuenta. Un tramo sin ticks de la historia llega con las [reglas 4.1.0](#semántica-ejecutable-de-las-reglas-de-los-lotes-410) del PR 6b, con el umbral por mercado de su perfil.

- **Entrada.** Un `RawSourceFrame` durable que responde a la operación, con el esquema de respuesta de la release fijada que compila quien llama. Las funciones son puras. Un frame que no es JSON o que responde a otra operación (`msg_type`) es un error del llamador, y lanza: los frames de un log pasan antes por su clasificación (`deriveBatchLog`).
- **Comprobaciones comunes**, en este orden, como en las [respuestas pedidas](#incidencias-de-respuestas-pedidas): un objeto `error` da `source_error_response`, salvo el rechazo de un multiplicador, y una respuesta que no cumple su esquema, `schema_validation_failed`. Las dos son `invalid_source_frame` de gravedad `error`, con la observación, la recepción y el hash del frame y el símbolo pedido de `echo_req` si lo trae.
- **`trading_times`** (`deriveTradingSessions`). El día sale de `echo_req.trading_times`, que tiene que ser una fecha `AAAA-MM-DD` real; si no, por ejemplo con `today`, `trading_date_unknown`, sin símbolo. Da un `TradingSession` por cada símbolo del perfil que trae la respuesta, en el orden de los símbolos. Un símbolo que no trae no da registro ni incidencia: su día queda sin horario (ADR-0024 §4). Uno que aparece dos veces, o cuyas horas no son coherentes, da `trading_times_inconsistent` con su símbolo, y los demás siguen. Las horas son coherentes si `times.open` y `times.close` tienen la misma longitud, con al menos un elemento, y o bien las dos son la lista `["--"]`, un día sin cotización, o cada pareja es de horas `HH:MM:SS` con la apertura antes del cierre y el contrato acepta los intervalos que salen. Un cierre `23:59:59` es el fin del día, y dos intervalos seguidos que se tocan se unen en uno.
- **`contracts_for`** (`deriveContractOffer`). El símbolo sale de `echo_req.contracts_for`. Entran las entradas de `CALL`, `PUT`, `MULTUP` y `MULTDOWN`; las demás no. Una de esas cuatro es coherente si es del mismo símbolo, `CALL` y `PUT` son de `contract_category` `callput` con un vencimiento `tick`, `intraday` o `daily` y duraciones de la forma `5m`, `1d` o `10t`, y `MULTUP` y `MULTDOWN` son de `multiplier` con `no_expiry`. Una incoherente, la falta de `available` o un conjunto que el contrato rechaza, como una duración mínima mayor que la máxima, da `contracts_for_inconsistent`, y dos del mismo tipo y vencimiento, `contracts_for_duplicate_entry`; en los dos casos no hay registro, así que sigue valiendo el anterior. Desde el PR 5a de ADR-0021 §9, el esquema de la respuesta es el de la release con `growth_rate_barrier_offsets` descrito en cada entrada, que Deriv manda en el `ACCU` de R_100 (`relaxContractsForResponseSchema`; ADR-0012 §2).
- **`proposal`** (`deriveContractQuote`). El contrato pedido sale de `echo_req`, y solo es suyo si es de los que pide el paso de los lotes: `basis` `stake`, `currency` `USD`, una apuesta mayor que cero, un sube/baja con una duración entera de 1 a 99 999 999 y su unidad, o un multiplicador mayor que cero, sin otros campos que los de la petición (`proposal`, `req_id`, `underlying_symbol`, `contract_type`, `amount`, `basis`, `currency`, `duration`, `duration_unit` y `multiplier`). Los importes y el multiplicador son el lexema del número, que no puede llevar exponente.
  - **El rechazo de un multiplicador.** Un error `ContractBuyValidationError` con `details.field` `multiplier`, a un multiplicador que es suyo, da `contract_rejected`, de gravedad `info`, con el símbolo, el tipo y el multiplicador pedidos y el código del error. Es la lista cerrada de ADR-0024 §4: cualquier otro error, como `RateLimit`, un mercado cerrado, `TradingDurationNotAllowed` u otro campo de `ContractBuyValidationError`, da `source_error_response` y no cambia qué se ofrece.
  - **Sin cotización.** Un contrato que no es suyo da `proposal_request_unsupported`. Si lo es, la respuesta da su `ContractQuote`, o `proposal_inconsistent` si al contrato le falta algo: `ask_price`, `payout` en un sube/baja o `commission` en un multiplicador, también si es `null`, que no son decimales sin exponente, un importe negativo o un `spot_time` que no es un entero de segundos.
- **Velas** (`deriveMarketCandles`). Una página de `ticks_history` con `msg_type` `candles`. La petición, de `echo_req`, tiene que ser de las del paso de los lotes: un símbolo, `style` `candles`, `granularity` 60, `start` y `end` enteros, con `end` no anterior a `start` y no `latest`, y solo los campos `ticks_history`, `style`, `granularity`, `start`, `end`, `count` y `req_id`; si no, `history_request_unsupported`. Cada vela tiene un `epoch` entero, desde el principio del minuto de `start` hasta `end`, estrictamente creciente, y sus cuatro precios con el `pip_size` de la respuesta, por la regla de `quote_decimal`, y el contrato la acepta. Si no, la página entera da `candles_inconsistent`, sin velas. La última vela, si su minuto no había terminado en `received_at_utc`, queda fuera sin incidencia, y una vela así que no es la última hace la página incoherente. Una página sin velas, como con el mercado cerrado, no da nada.
- **Ticks de la historia** (`deriveHistoryDownloadTicks`). Una página de `ticks_history` con `msg_type` `history`, con una petición como la de las velas pero con `style` `ticks` o sin `style`, y sin `granularity`; si no, `history_request_unsupported`. La página pasa las comprobaciones de `readHistoryTicks` (ADR-0015 §4) con su `start` y su `end`; si no, `history_inconsistent`, sin ticks. Cada tick es un `MarketTick` 1.1.0 con el origen `history_download`, la procedencia del frame y `quality_flags` vacío.
- **Un log** (`deriveBatchLog`). Recorre los source events de un log de los lotes en su orden y convierte cada frame según su `msg_type`: `trading_times`, `contracts_for`, `proposal`, `candles`, `history` o `active_symbols`. Los eventos de conexión no dan nada. Un frame que no es JSON da `payload_not_json`, y uno con otro `msg_type`, `unexpected_msg_type`, los dos sin símbolo. Un error a `ticks_history`, que Deriv manda con `msg_type` `ticks_history`, da `source_error_response` con el símbolo pedido. La respuesta `active_symbols`, el catálogo de los lotes (ADR-0021 §3), no da registro: el raw la conserva, y una inválida da su incidencia con el motivo del catálogo (ver `SourceCatalogSnapshot`), con el normalizador 2.0.0. Así, desde el 2026-12-22, cada respuesta con un `pip_size` con exponente da `catalog_exponent_not_supported`, también después de la precisión del 2026-12-28 de ADR-0012 §7: cambiarlo cambiaría lo que dan las reglas 4.0.0 y 4.1.0 con frames que ya están en datasets publicados. Por eso lo cambian otras reglas, las [6.0.0](#semántica-ejecutable-de-las-reglas-de-los-lotes-600), solo en los logs nuevos de los horarios.
- **Velas que faltan** (desde el PR 5d1 de ADR-0021 §9). Un minuto está pedido si una página de velas respondida, válida o no (también con un error, como `RateLimit`), cuya petición es de las del paso de los lotes, pide su vela, como las acepta la regla de las velas: desde el minuto de su `start` hasta el de su `end`. Cuenta si ya había terminado al recibirse la página y si cae entero dentro de un intervalo del horario de su símbolo y su día: el último `TradingSession` recibido para ese día entre los mismos eventos, los del dataset. Un minuto pedido sin vela de ninguna página falta. Cada tramo de minutos seguidos que faltan, por símbolo, da un `candle_missing`, con el tramo, la observación de la última página que pidió su primer minuto en `observed_ref` y la de los horarios que usó en `related_refs`. Sin horario de su día en el dataset, un minuto no se comprueba, y uno que ninguna página pidió, como los de una vuelta abandonada, tampoco: su día queda corto sin incidencia. Por eso el paso de los lotes pide, antes de las páginas de cada día, el `trading_times` de ese día, y el 5d2 publica cada día de velas con su horario en un solo dataset.
- **Repetidos entre páginas.** Cuenta el primero, en el orden del log, y el repetido no es un registro. Una vela con el mismo símbolo y minuto que la primera, la que cuenta, da `candle_repeated`, `warning` si es igual a ella y `error` si trae otros precios. Un tick con la misma huella que otro que cuenta da `duplicate_exact`, y uno con el mismo símbolo e instante y otra huella, `source_time_conflict`, como en las reglas en vivo, pero sin quedar en la lista con su marca. Solo se compara con el tick que cuenta: una tercera copia igual a la segunda, que no contó, da otro `source_time_conflict` contra el primero, y no `duplicate_exact`. Las tres llevan la observación del primero en `related_refs`, y la del repetido en `observed_ref`.
- **Orden.** Cada clase sale en su orden canónico (ver «Canonicalización y orden»), y las incidencias, por `observed_at_utc`, tipo e `incident_id`, como en los datasets en vivo.
- **Política de segmentos 2.0.0** (`BATCH_SEGMENT_POLICY`). La de las secuencias en vivo, con el segmento cerrado además a las 15 respuestas: el motivo es `raw_frames`, porque cada respuesta es un frame raw, y los demás eventos no cuentan. Mantiene los 64 MiB y la ventana de 5 minutos: un segmento que no llega a 15 respuestas se cierra con el primer evento que llega 5 minutos o más después del suyo primero, que puede ser de la misma ejecución o de otra, si antes no se cierra de forma explícita (ADR-0005 §5), lo que fija el PR 5. `evaluateSegmentRotation` recibe la política; sin ella, sigue la 1.0.0 de las secuencias en vivo. La usará el paso de los lotes desde el PR 5. (Precisión del PR 5c1 de ADR-0021 §9: el comando de los lotes abre el log con esta política, que el segmento cerrado lleva en `segment_policy_version`, y al terminar cada secuencia de una ejecución cierra el segmento abierto de forma explícita, con el motivo `requested`. Si una escritura falla o el proceso se corta, el segmento queda abierto hasta la siguiente ejecución que escribe en esa secuencia, que lo cierra igual, con `requested`, antes de escribir nada, también si con un corte escribe en el log siguiente. En los horarios y las velas, si la vuelta del día ya estaba entera, esa ejecución es la del día siguiente. Así ningún segmento de los lotes mezcla dos ejecuciones, aunque la conexión de la que falló quede sin su `ConnectionClosed`.)

Implementado en `packages/domain/src/batch-rules.ts` (`BATCH_RULE_SET`, `deriveTradingSessions`, `deriveContractOffer`, `relaxContractsForResponseSchema`, `deriveContractQuote` y `compareBatchRecords`), en `batch-series.ts` (`deriveMarketCandles`, `deriveHistoryDownloadTicks` y `deriveBatchLog`), en `segment-policy.ts` y, la publicación de sus datasets, en `batch-publication.ts` (`batchSourceSchemaBytes`, `createBatchLogConfig` y `buildBatchDatasetPublication`). Sus vectores sintéticos están en `packages/domain/test/batch-rules.test.ts`, `batch-series.test.ts` y `batch-publication.test.ts`, que corren con `pnpm run test:vectors` bajo las mismas guardas de reloj, azar y red.

### Semántica ejecutable de las reglas de los lotes 4.1.0

Desde el PR 6b de [ADR-0021](adr/0021-mercados-reales-y-fuentes-de-investigacion.md) §9, para las dos historias de ticks de ADR-0021 §4. Son las [4.0.0](#semántica-ejecutable-de-las-reglas-de-los-lotes-400) con una regla más, y todas sus incidencias llevan el esquema 3.1.0. Solo las usan los perfiles de la historia de ticks: los de las cotizaciones y las velas y el v1 de los horarios siguen con las 4.0.0, que no cambian, y también el de la historia de las velas del PR 6d, que pide lo mismo que las velas de cada día; el v2 de los horarios, desde el PR del catálogo de los horarios, va con las [6.0.0](#semántica-ejecutable-de-las-reglas-de-los-lotes-600). Su normalizador es el mismo conjunto, el 4.1.0.

- **El perfil.** El de una historia lleva su símbolo (`symbol`), que es el que se busca en `trading_times`, y su umbral, `maximum_tick_gap_ms`, en segundos enteros y mayor que cero. Solo un perfil con las reglas 4.1.0 los lleva, y los lleva los dos.
- **Ticks que faltan.** Un segundo está pedido si una página de ticks de la historia respondida, válida o no (también con un error, como `RateLimit`), cuya petición es de las del paso de los lotes, lo pide, de su `start` a su `end`. Cuenta si ya había terminado al recibirse la página y si cae entero dentro de un intervalo del horario de su símbolo y su día, como en las velas que faltan. Los segundos pedidos seguidos, también de páginas distintas, forman un tramo comprobado. Dentro de él, cada tramo de segundos seguidos sin ningún tick que cuenta y que dura al menos el umbral da un `tick_gap`, con su primer y su último segundo, la observación de la última página que pidió su primer segundo en `observed_ref` y la de los horarios de sus segundos en `related_refs`. Así, entre dos ticks, la separación pasa del umbral, como `maximum_event_gap_ms` en la captura, y en cada borde de lo comprobado cuenta como si hubiera un tick en el segundo de fuera. Sin umbral para su símbolo, o sin horario de su día, un segundo no se comprueba. Un tramo así nunca se rellena. Como cada dataset se reproduce solo, un tramo que cruza el borde entre dos datasets se mide en cada uno hasta su borde: si los dos trozos quedan por debajo del umbral, ninguno lo registra, aunque juntos lo pasen. En R_100, un tick que falta siempre se registra, porque con un umbral de 2 s y un tick cada 2 s uno de los dos trozos llega al umbral.

### Semántica ejecutable de las reglas de los lotes 6.0.0

Desde el PR del catálogo de los horarios ([ADR-0012](adr/0012-catalogo-y-adaptador-publico-de-deriv.md) §7, precisión de ese PR). Son las [4.0.0](#semántica-ejecutable-de-las-reglas-de-los-lotes-400), con el mismo esquema de incidencias, el 3.0.0, y una sola diferencia: una respuesta a `active_symbols` se comprueba con el normalizador de catálogo 2.1.0, y no con el 2.0.0 ([`SourceCatalogSnapshot`](#sourcecatalogsnapshot)). Un `pip_size` con exponente, como el `1e-05` que manda Deriv desde el 2026-12-22, ya no invalida el catálogo, y la respuesta no da registro ni incidencia; uno con un exponente de más de 20 en valor absoluto sigue dando `catalog_exponent_not_supported`, y los demás motivos del catálogo, los mismos. Con todo lo demás dan lo mismo que las 4.0.0, con su `quality_rule_version`. Son mayores porque cambian el resultado de una entrada que las 4.0.0 ya definen, y el número sigue a las reglas 5.0.0 (ver «Versionado y compatibilidad»). Su normalizador es el mismo conjunto, el 6.0.0, y no llevan el umbral del tramo sin ticks, que es de las 4.1.0.

Solo las usa el perfil v2 de los horarios, `deriv_options-lotes-v2-horarios`, que es el v1 con estas reglas y pide lo mismo. `buoh-operaciones` lo da a cada log nuevo de `lotes_horarios`, y los ya preparados se quedan con el v1, porque cada log se deriva entero con un solo perfil ([ADR-0020](adr/0020-datasets-vivos.md) §4). El paso de los lotes acepta las dos versiones en la fila de un log de los horarios, y la publicación y el motor `shadow` las aceptan y arman las reglas de la suya. Con cualquier otra fila, el paso de los lotes y la publicación siguen dando `profile_mismatch`, y el motor `shadow` no lee ese log, como hasta hoy. `data:replay` y el backtest leen las reglas del dataset, y una versión de los lotes que no conocen sigue siendo `VERSION_UNSUPPORTED` (`version_unsupported` en el backtest); el motor de investigación no mira esa versión. Las cotizaciones, las velas y las historias no piden `active_symbols`, así que siguen con su v1.

Implementado en `packages/domain/src/batch-rules.ts` (`BATCH_SCHEDULES_RULE_SET`, con `catalog_normalizer_version` en cada conjunto) y `batch-series.ts`, y el perfil, en `apps/market-data-worker/src/deriv/batch-profile.ts` (`derivSchedulesProfile('v2')`, `batchLogProfileVersion` y `newBatchProfileVersion`). Sus vectores están en `packages/domain/test/batch-series.test.ts`, `batch-rules.test.ts` y `batch-publication.test.ts`.

### Validador del esquema de fuente

Desde F1.4b ([ADR-0012](adr/0012-catalogo-y-adaptador-publico-de-deriv.md) §2), el validador se elige por el `$schema` del documento de esquema de fuente:

- draft 2020-12: `Ajv2020`, como en los vectores;
- draft-04: `ajv` con `ajv-draft-04`, como en Deriv;
- cualquier otro: crear el perfil falla.

Los dos validan en modo estricto. En draft-04 solo se admiten como anotación, sin validar, las palabras clave `auth_required` y `examples` de la release fijada de Deriv. El `$schema` tiene que coincidir exactamente con `https://json-schema.org/draft/2020-12/schema` o con `http://json-schema.org/draft-04/schema#`, y un documento sin `$schema` también se rechaza. El replay obtiene el mismo validador del esquema que el dataset publica. Implementado en `packages/domain` (`compileSourceSchema`), que usan el perfil del pipeline y el esquema del catálogo.

### Perfil de medición

Desde F1.4b ([ADR-0012](adr/0012-catalogo-y-adaptador-publico-de-deriv.md) §8), el perfil de calidad admite `purpose: "measurement"`, opcional.

- Sin ese campo, el perfil es de publicación, como hasta ahora; los perfiles existentes conservan sus bytes y sus hashes.
- Un perfil de medición usa las reglas 2.0.0, declara `non_tick_msg_types` y no lleva `maximum_delivery_delay_ms` ni `maximum_event_gap_ms`. Los umbrales live se fijan después con lo que mida el smoke.
- La publicación lo rechaza, así que nunca publica. El ingestor, el normalizador y, desde F1.5, la derivación del estado vivo lo aceptan.
- Un perfil con `purpose: "measurement"` y algún umbral, o con `purpose` de otro valor, se rechaza.
- Implementado en `packages/domain`: `createPipelineProfile` expone `purpose`; `publicationThresholds` falla con un perfil de medición, y `buildDatasetPublication` la llama antes de leer nada.
- Desde F1.5 ([ADR-0015](adr/0015-reconexion-recuperacion-y-salud-f1-5.md) §2), `deriveMarketData` acepta un perfil de medición para derivar el estado vivo (salud, condiciones y continuidad). `derivationThresholds` da `null` como umbrales de un perfil de medición. Sin umbral de retraso no se evalúa `delivery_delayed`. Sin umbral de hueco, la separación tras una reconexión nunca demuestra continuidad (lo que en las reglas 1.0.0 decide `maximum_event_gap_ms`): el símbolo sigue pendiente hasta que lo decide un `HistoryRecoveryResult` que cubre su hueco. `pendingGaps` da cada hueco pendiente: `from_event_time_utc`, el high-watermark del inicio + 1 ms, y `to_event_time_utc`, el primer tick posterior al último cierre − 1 ms (nunca antes de `from_event_time_utc`), o `null` mientras ese tick no llegue. No hace falta otra `quality_rule_version` (ADR-0015 §2, «Versionado»).
- Desde el PR 3 de [ADR-0015](adr/0015-reconexion-recuperacion-y-salud-f1-5.md) §13, el perfil de Deriv es el v2 (`deriv_options-measurement-v2-<símbolo>`, conector `deriv-options-ws-1.1.0`): declara además `history`, la respuesta a `ticks_history`.

### Registro operativo de persistencia y límites

Implementado en F1.3b ([ADR-0005](adr/0005-persistencia-local-y-formato-fisico-f1-3.md), `apps/market-data-worker/src/operational`). Vive en tablas PostgreSQL append-only (`operational_incidents`, `operational_conditions`) separadas de los datasets y nunca entra en sus artifacts. Cada escritura se valida con `validateConditionCausality` antes de persistirse. Sus incidencias declaran reglas 1.0.0 y esquema de incidencias 1.0.0 sea cual sea el perfil de la fuente: las reglas de persistencia y límites son las mismas en ambos conjuntos y nunca llevan `invalid_source_frame`.

| Campo | `persistence_unavailable` | `source_limit_exceeded` |
|---|---|---|
| `severity` | `critical` | `error` si impone `paused` (`websocket_frame`, `in_memory_queue_*`); `critical` si impone `failed` (`schema_*`) |
| `observed_ref` | `observation_id` del frame afectado si ya se asignó; si no, un UUIDv7 nuevo del generador inyectado que identifica el intento | igual |
| `related_refs` | último source event durable, o `[]` si no existe | igual, salvo un límite de esquema (`schema_*`) de la sesión de ingesta del worker, que prepara los esquemas antes de tomar el bloqueo y abrir el log: esa incidencia lleva `[]` |
| `symbol` | `null` salvo atribución cierta | `null` salvo atribución cierta sin parsear contenido fuera del límite |
| `observed_at_utc` | reloj UTC inyectado al detectar | igual |

- La condición se abre en el mismo instante con `cause_refs = [incident_id]` y solo si su clave (`source + stage` o `source + resource`) no está abierta; una repetición registra incidencia sin reabrir.
- Se resuelve con el primer source event durable que demuestra la capacidad restaurada: para persistencia, el primer evento confirmado tras recuperar; para límites, el `ConnectionOpened` que reabre la entrada. `cause_refs = [apertura, ese evento]` y `resolution_reason` es `persistence_restored` o `input_reopened`.
- Si PostgreSQL no está disponible no se puede registrar: se emite una alerta estructurada y sanitizada en stderr, sin afirmar persistencia y sin inserción retroactiva posterior.
- El motivo (`evidence.reason`) es el código o nombre del error de almacenamiento, nunca su mensaje.
- Mientras quede una condición abierta, incluida una de una ejecución anterior, la entrada sigue cerrada hasta el `ConnectionOpened` que la resuelve. (Precisión de [ADR-0030](adr/0030-captura-durante-un-fallo-de-r2.md) §3 y §4.) Desde su PR de código, la `persistence_unavailable` de una escritura del objeto de un evento o de un segmento que se está reintentando no cierra la entrada: la conexión sigue, y la resuelve el primer evento confirmado con una hora posterior a la apertura. Si la escritura no se confirma, la entrada se cierra como dice este punto.

Desde F1.4b ([ADR-0012](adr/0012-catalogo-y-adaptador-publico-de-deriv.md) §3 y §4), el transporte también registra aquí dos límites que actúan antes del `RawFirstIngestor`:

- el frame que el cliente WebSocket corta por superar 1 048 576 bytes. Su `observed_value` es la suma de las longitudes declaradas hasta el fragmento que supera el límite (en un mensaje sin fragmentar, su tamaño), y su `observed_ref`, un UUIDv7 nuevo, porque el frame nunca llega;
- la cola en memoria llena (`in_memory_queue_events` o `in_memory_queue_bytes`), con el `observation_id` del frame que no cupo.

En los dos casos el transporte pausa el ingestor y cierra la entrada con `ConnectionClosed` (`closure_type: transport_error`, con el recurso como motivo). No es un cierre pedido: se pierden datos, así que las reglas abren `connection_lost` y dejan pendiente la continuidad de los símbolos afectados.

#### Registro de la publicación en `buoh_datasets`

Desde el PR 3b de [ADR-0020](adr/0020-datasets-vivos.md) §13, la publicación de los datasets vivos tiene su propio registro, en las tablas `operational_incidents` y `operational_conditions` de `buoh_datasets` (ADR-0020 §9). Solo registra `persistence_unavailable`, con la etapa de la escritura que falló: `normalized_object_write`, `manifest_write` o `manifest_commit`, también cuando el `COMMIT` es ambiguo, con el motivo `commit_outcome_unknown`. La consulta previa es una lectura, y un conflicto (`publication_conflict`) no cambia al repetirlo: ninguno de los dos entra. Una publicación no produce source events, así que sus referencias son las de la publicación:

| Campo | `persistence_unavailable` de la publicación |
|---|---|
| `observed_ref` | el `publication_id` del intento que falló, el UUIDv7 que ya lo identifica |
| `related_refs` | el `publication_id` de la última publicación confirmada en el entorno, o `[]` si no hay ninguna |
| `symbol` | `null` |
| `observed_at_utc` | reloj UTC inyectado al detectar |

- La resuelve la primera publicación confirmada después de la apertura: `cause_refs = [apertura, su publication_id]`, a la hora de su `published_at_utc`, con `resolution_reason` `persistence_restored`. Una publicación confirmada resuelve solo las condiciones abiertas antes de su hora. Por eso un `commit_outcome_unknown` que la ejecución siguiente encuentra confirmado no resuelve nada: su hora es anterior a la apertura, y lo resuelve la publicación nueva siguiente.
- `validateConditionCausality` recibe, solo en este registro, las publicaciones confirmadas que citan sus condiciones (`confirmedPublications`, cada una con su `publication_id` y su `published_at_utc`). Con ellas, un `publication_id` es una referencia conocida, y cada resolución de `persistence_unavailable` tiene que citar una de ellas, a su misma hora y posterior a la apertura; si no, falla con `CONDITION_PUBLICATION_MISMATCH`. Los demás registros y la validación de los datasets no las pasan, así que en ellos un `publication_id` sigue siendo una referencia desconocida (`CONDITION_REFERENCE_UNKNOWN`).
- Si PostgreSQL no responde, solo quedan la alerta saneada y el informe del paso, como en el log.

### Incidencias de respuestas pedidas

Desde F1.4b ([ADR-0012](adr/0012-catalogo-y-adaptador-publico-de-deriv.md) §6). Las reglas 2.0.0 no comprueban las respuestas declaradas en `non_tick_msg_types`. Quien pidió una respuesta declarada la compara con el esquema de respuesta de su operación en la release fijada; la del catálogo, desde la precisión del 2026-11-25 de ADR-0012 §2, sin exigir `underlying_symbol_type` ([«SourceCatalogSnapshot»](#sourcecatalogsnapshot)). Si la respuesta trae `error`, no cumple ese esquema o, en el catálogo, no puede convertirse en snapshot, quien la pidió registra un `DataQualityIncident`:

| Campo | Valor |
|---|---|
| `incident_type` | `invalid_source_frame` |
| `schema_version` y `quality_rule_version` | `2.0.0` |
| `severity` | `error` |
| `observed_ref` y `observed_at_utc` | `observation_id` y `received_at_utc` del frame |
| `related_refs` | `[]` |
| `symbol` | `null`: ninguna respuesta declarada es de un símbolo. Es una diferencia deliberada con la atribución de las reglas 2.0.0, que acabaría en el único símbolo del perfil |
| `evidence` | `raw_payload_sha256` y el motivo: `source_error_response`, `schema_validation_failed`, uno de los del catálogo o, solo en las respuestas de historia, `history_inconsistent` |

Así, la incidencia se puede volver a derivar del frame durable. La de un catálogo depende también del normalizador y del esquema que usaba la captura al recibir el frame (ver `SourceCatalogSnapshot`): el 1.0.0, con el esquema de la release tal cual, hasta el PR de la precisión del 2026-11-25 de ADR-0012 §7; el 2.0.0 desde ese PR; y el 2.1.0 desde que se instala el de la precisión del 2026-12-28. Con el 2.1.0, un `pip_size` con exponente solo da `catalog_exponent_not_supported` si su exponente pasa de 20 en valor absoluto. La incidencia no guarda el normalizador: lo da la versión del código que corría al recibir el frame. Vive en la tabla PostgreSQL append-only `requested_response_incidents`, fuera de los datasets y del registro operativo: no abre condiciones ni cambia la salud. Desde el PR del arreglo urgente de la publicación detenida ([ADR-0012](adr/0012-catalogo-y-adaptador-publico-de-deriv.md) §6, precisión de ese PR), el aviso de que cierra el servidor, un `error` con `code` `ServerClosing` en la respuesta a `ping`, `time` o `forget_all`, no deja incidencia, aunque `checkRequestedResponse` dé `source_error_response`: lo comprueba quien pidió la respuesta (`#checkResponse`, en `apps/market-data-worker/src/deriv/connection.ts`). Como el normalizador, la regla la da la versión del código que corría al recibir el frame.

En `packages/domain`, `checkRequestedResponse` hace las dos comprobaciones comunes en orden (un objeto `error` y después el esquema de la operación), y `deriveRequestedResponseIncident` arma la incidencia de esta tabla. Desde el PR 6 de F1.4b, el worker la guarda con `PostgresRequestedResponseIncidentStore` (migración `0003`); la misma incidencia, con el mismo `incident_id`, no añade fila.

El perfil de Deriv no declara `ticks` ni `error`. Una suscripción fallida (`msg_type` `ticks`) y la respuesta a un método desconocido (`msg_type` `error`) llegan con un objeto `error`, y las reglas 2.0.0 ya las registran como `source_error_response`.

Desde el PR 3 de [ADR-0015](adr/0015-reconexion-recuperacion-y-salud-f1-5.md) §13 (§4), quien pide `ticks_history` comprueba igual su respuesta `history`, con `checkRequestedResponse`; `schema_validation_failed` es solo para la que no cumple el esquema de respuesta. Además, la página tiene que ser coherente: traer el objeto `history`, sus arrays `times` y `prices`, y `pip_size`, con `pip_size` de valor entero de 0 a 18, también escrito con una fracción de ceros (`2.0`, como lo manda el canal real en la historia; `pipSizeFromNumberLexeme`, en `packages/domain`), `times` y `prices` de la misma longitud, tiempos enteros estrictamente crecientes dentro del rango pedido y precios que acepta con ese `pip_size` la regla de `quote_decimal` (`canonicalQuoteDecimal`, en `packages/domain`); si no, el motivo es `history_inconsistent`, también cuando cumple el esquema pero le falta uno de esos miembros. Una petición de historia rechazada llega con `msg_type` `ticks_history` y un objeto `error`; el perfil v2 no lo declara, así que la registran las reglas 2.0.0 y no deja incidencia de respuesta pedida.

`history_inconsistent` (una página de historia incoherente) existe en `packages/domain` desde el PR 3 y es solo para las respuestas de historia. En PostgreSQL, `requested_response_incidents` lo admite desde la migración `0004`, del PR 5 de ADR-0015 §13; la `0003` no lo admitía.

## Mensajes de la API

Los mensajes de la API de buoh (`apps/api`, [ADR-0019](adr/0019-api-cuentas-y-auditoria.md) §6) están en `packages/contracts/src/api.ts`. Las rutas van bajo `/api/v1/`, y la versión de un mensaje es la de su ruta: estos mensajes no llevan `schema_version`, y un cambio incompatible crea `/api/v2/` (la excepción de `ResearchSearchRegistration` y `ResearchSearch` en el PR 4d2 de ADR-0023, que no tenían ningún cliente, está en ADR-0019 §6). El primero fue el del catálogo, `GET /api/v2/datos/catalogo` (`DataCatalog`, más abajo; ADR-0019 §6, precisión del 2026-11-25). La API valida con ellos cada entrada y cada salida. Su descripción OpenAPI 3.1 sale de ellos y de la tabla de rutas de la API, en `apps/api/generated/openapi.json`, y no se edita a mano (`pnpm run openapi:generate`; `pnpm run openapi:check` lo comprueba). No tienen JSON Schema propio en `generated/`: lo lleva ese OpenAPI. Las excepciones son los de las rutas del motor de investigación y el error (`ApiError`), que valida `research/python` (PR 4d2 de [ADR-0023](adr/0023-motor-de-investigacion.md) §14).

```text
ApiError {
  error:
    | { code: "invalid_request" | "not_found" | "internal" | "csrf_rejected"
              | "invalid_link" | "invalid_code" | "not_ready" | "postgres_unavailable"
              | "unauthenticated" | "invalid_credentials" | "credential_disabled"
              | "storage_unavailable" | "limit_reached",
        request_id: UUID }
    | { code: "rate_limited", request_id: UUID, retry_after_seconds: 1..3600 }
    | { code: "password_rejected", request_id: UUID,
        reason: "too_short" | "too_long" | "common_password" | "context_words" }
    | { code: "search_rejected", request_id: UUID,
        reason: "datasets_not_covered" | "sequence_mismatch" | "sequence_unknown"
              | "too_many_datasets" }
    | { code: "summary_rejected", request_id: UUID,
        reason: "already_summarized" | "list_invalid" | "list_mismatch" | "list_missing"
              | "part_missing" | "summary_mismatch" }
    | { code: "backtest_rejected", request_id: UUID,
        reason: "already_registered" | "confirmation_not_summarized" | "execution_mismatch"
              | "not_a_finalist" | "parity_invalid"
              | "part_missing" | "result_invalid" | "result_mismatch" | "result_missing"
              | "search_not_summarized" | "series_mismatch" | "spec_invalid" | "spec_missing"
              | "window_mismatch" }
    | { code: "freeze_rejected", request_id: UUID,
        reason: "already_frozen" | "backtest_invalid" | "confirmation_interrupted"
              | "confirmation_not_summarized" | "demonstration_pending" | "family_blocked"
              | "family_pending" | "not_a_finalist" | "search_not_summarized" | "summary_mismatch"
              | "too_many_open" | "window_overlap" }
    | { code: "decision_rejected", request_id: UUID,
        reason: "already_decided" | "evidence_pending" | "not_promotable" | "shadow_limit" }
    | { code: "confirmation_rejected", request_id: UUID,
        reason: "already_confirmed" | "already_summarized" | "confirmation_mismatch"
              | "definition_invalid" | "definition_missing" | "finalists_mismatch"
              | "list_invalid" | "list_mismatch" | "list_missing" | "not_confirmable"
              | "part_missing" | "search_not_summarized" | "summary_mismatch"
              | "version_mismatch" }
}

ApiHealth {
  status: "ok"
}

LinkSecretRequest { token: LinkToken }           # POST /api/v1/enlace/secreto
LinkSecret {
  purpose: "enrollment" | "reset",
  username: Username,
  expires_at_utc: UtcTimestampMs,                # el vencimiento del enlace
  totp: { secret: Base32 (32 caracteres), uri: "otpauth://totp/buoh:<username>?secret=<secret>&issuer=buoh&algorithm=SHA1&digits=6&period=30" }
}
LinkUseRequest { token: LinkToken, password: texto de 1 a 1024 caracteres (puntos de código), bien formado, code: 6 cifras }   # POST /api/v1/enlace
LinkUse { result: "account_enrolled" | "credential_reset" }

SessionLoginRequest { username: Username, password: igual que la del enlace, code: 6 cifras }   # POST /api/v1/sesion
SessionInfo { csrf_token: 64 hexadecimales }     # inicio de sesión (201) y GET /api/v1/sesion (200)
EmptyRequest { }                                 # cuerpo de DELETE /api/v1/sesion y DELETE /api/v1/sesiones
SessionsClosedResult { closed: 0..1000 }         # cuántas sesiones se cerraron
AuditEvents { events: AuditEvent[] }             # GET /api/v1/auditoria
AccountPreferences { theme: "night" | "day" }    # GET y POST /api/v1/preferencias (F2.4)
PreferencesRequest { theme: "night" | "day" }    # cuerpo de POST /api/v1/preferencias

DataHealth {                                     # GET /api/v1/datos/salud (F2.4)
  log: 1..999999 | null,                         # el log activo
  observation:
    | { status: "completed", observed_at_utc: UtcTimestampMs, report: HealthReport,
        alerts: { event: Código, reason: Código | null }[] }
    | { status: "failed", observed_at_utc: UtcTimestampMs, reason: Código, code: Código | null }
    | null                                       # sin observación; siempre null si log es null
}

DataChartQuery {                                 # GET /api/v1/datos/grafico?hours=<n>&symbol=<s> (F2.4)
  hours: "1" .. "24",                            # en frxXAUUSD, "1" .. "12"
  symbol: "R_100" | "frxXAUUSD" = "R_100",
}
DataChart {
  log: 1..999999 | null,                         # el log activo; sin él, sin ticks, huecos ni inicio
  source: texto, symbol: texto,                  # deriv_options y R_100 o frxXAUUSD
  from_utc: UtcTimestampMs, to_utc: UtcTimestampMs,   # horas enteras, de 1 a 24 (12 en frxXAUUSD)
  log_started_at_utc: UtcTimestampMs | null,     # el primer evento del log, o null si está vacío
  ticks: { offsets_ms: entero ≥ 0 [], quotes: DecimalString [] },   # un tick por instante, en orden
  gaps: {
    from_utc: UtcTimestampMs, to_utc: UtcTimestampMs | null,
    cause: "connection_lost" | "capture_stopped",
    history: "recovered" | "partial" | "unavailable" | "pending" | "not_requested",
    reason: Código | null, recovered_ticks: entero ≥ 0 | null
  }[]                                            # los que tocan la ventana, en orden de inicio
}
DataCatalog {                                    # GET /api/v2/datos/catalogo (F2.4)
  log: 1..999999 | null,
  catalog: { source: texto, version: entero ≥ 1, received_at_utc: UtcTimestampMs,
             source_schema_release: texto, content_sha256: Sha256Hex,
             entries: DerivActiveSymbolEntry [] } | null   # las de la 2.0.0; null si log es null
}
DataEvents {                                     # GET /api/v2/datos/eventos (F2.4; PR 5e de ADR-0021)
  sequences: {                                   # por su nombre, sin repetir
  sequence: SequenceName,
  logs: 1..999999 [],                            # los leídos, de mayor a menor, sin repetir
  events: (                                      # 200 como mucho, del más nuevo al más viejo
    | { kind: "catalog_version", log, at_utc, source, version: entero ≥ 1,
        snapshot_id: "sha256:" + Sha256Hex, content_sha256: Sha256Hex, entry_count: entero ≥ 1 }
    | { kind: "publication", log, at_utc, source, dataset_id: DatasetId,
        publication_id: UUIDv7, state: "active" | "superseded" }
    | { kind: "incident", log, at_utc, source, incident_id: "sha256:" + Sha256Hex,
        severity: Severity, symbol: texto | null,
        incident_type: "persistence_unavailable", evidence: { stage: PersistenceStage, reason: Código } }
    | { …, incident_type: "source_limit_exceeded",
        evidence: { resource, unit, observed_value: entero ≥ 0, maximum_value: entero ≥ 0 } }
    | { …, incident_type: "invalid_source_frame",
        evidence: { reason: Código, raw_payload_sha256: Sha256Hex } }
    | { kind: "condition", log, at_utc, source, condition_event_id: "sha256:" + Sha256Hex,
        condition_key: ConditionKey, condition_type: ConditionType, symbol: texto | null,
        action: "opened" | "resolved", resolution_reason: Código | null }
  )[],
  truncated: booleano                            # si quedaron fuera otros más viejos
  } []                                           # cada una con algún log o algún evento
}
DataDatasetSummaries {                           # GET /api/v3/datos/datasets (PR 5 de ADR-0032)
  sequences: {                                   # por su nombre, sin repetir
  sequence: SequenceName,
  dataset_count: entero ≥ 1,
  latest_published_at_utc: UtcTimestampMs,
  verified_count, failed_count, pending_count: entero ≥ 0,   # suman dataset_count
  with_incidents_count: entero ≥ 0               # como mucho dataset_count
  } []
}
DataDatasetsPageQuery {                          # GET /api/v3/datos/datasets/{sequence}?page=<n>
  page: "1".."99999"                             # cinco cifras como mucho, sin ceros delante
}
DataDatasetsPage {                               # GET /api/v3/datos/datasets/{sequence}?page=<n> (PR 5 de ADR-0032)
  sequence: SequenceName, page: 1..99999, page_count: entero ≥ 1, dataset_count: entero ≥ 1,
  datasets: {                                    # 20 como mucho, del más nuevo al más viejo
    dataset_id: DatasetId, publication_id: UUIDv7, published_at_utc: UtcTimestampMs,
    source: texto, symbols: texto [],            # al menos uno, en orden y sin repetir
    log: 1..999999, first_segment: entero ≥ 0, last_segment: entero ≥ first_segment,
    event_time_from_utc: UtcTimestampMs | null, event_time_to_utc: UtcTimestampMs | null,
    source_event_count, raw_frame_count, normalized_tick_count, incident_count,
    condition_event_count: entero ≥ 0,
    quality_rule_version: "x.y.z", quality_profile_id: texto,
    clean: booleano, pending_continuity_symbols: texto [], open_condition_types: ConditionType [],
    incidents: { incident_type: DataQualityIncidentType, severity: Severity, count: entero ≥ 1 } [],
    verifications: {
      verify_only: { status: "passed" | "failed" | "incomplete", verified_at_utc: UtcTimestampMs,
                     error_code: ReplayErrorCode | null } | null,
      recompute: … | null
    },
    batch: {                                     # null con un core 1.0.0, el de la captura en vivo
      candle_time_from_utc: UtcTimestampMs | null, candle_time_to_utc: UtcTimestampMs | null,
      market_candle_count, trading_session_count, contract_offer_count,
      contract_quote_count: entero ≥ 0
    } | null
  } []                                           # cada dataset sale una vez
}
StrategyVersions {                               # GET /api/v2/estrategias (F2.6; PR de la marca de demostración)
  versions: {                                    # 100 como mucho, de la más nueva a la más vieja
    version_id: VersionId, registered_at_utc: UtcTimestampMs,
    definition: StrategyDefinition, state: StrategyLifecycleEvent,  # el último
    demonstration: booleano                      # la suya o, en shadow, la de la congelada de la que viene
  } [],
  truncated: booleano                            # si quedaron fuera otras más viejas
}
StrategyVersion {                                # GET /api/v1/estrategias/{id} (F2.6)
  version_id: VersionId, registered_at_utc: UtcTimestampMs, definition: StrategyDefinition,
  lifecycle: StrategyLifecycleEvent [],          # de 1 a 200, del más nuevo al más viejo
  truncated: booleano
}
StrategyEvidence {                               # GET /api/v1/estrategias/{id}/informe (F2.8)
  version_id: VersionId,
  evidence: { report_id: "sha256:" + 64 hex, completed_at_utc: UtcTimestampMs,
              report: EvidenceReport } | null,  # null hasta que termina su prueba
  decision: StrategyDecision | null              # la del propietario; solo con el informe
}
StrategyLifecycleEvent {
  event_id: UUIDv7, state: "draft" | "reviewed" | "active" | "paused" | "retired",
  actor: "account" | "system" | "research_engine",
  reason: 1 a 64 caracteres de a-z, 0-9 y "_", empezando por una letra,
  recorded_at_utc: UtcTimestampMs, audit_event_id: UUIDv7   # su entrada de auditoría
}
LaboratoryEngine {                               # GET /api/v1/laboratorio/motor (F2.6b; ADR-0027)
  read_at_utc: UtcTimestampMs,                   # la hora de la lectura
  latest: { source: "note",                      # la nota de cada minuto
            hour: "AAAA-MM-DDTHH",               # su carpeta en estado/notas/, una hora UTC
            object_sha256: Sha256Hex,            # su nombre en esa carpeta
            stored_at_utc: UtcTimestampMs,       # cuándo la guardó R2
            note: ResearchEngineNote | null }    # null: no vale
        | { source: "status",                    # el estado de cada hora, si es más nuevo
            object_sha256: Sha256Hex,            # su nombre en estado/estados/
            stored_at_utc: UtcTimestampMs,
            status: ResearchEngineStatus | null } | null,
  too_many_objects: booleano,                    # entonces latest es null
  future_notes: booleano,                        # dejó fuera una carpeta con una hora futura
  datasets: {                                    # los datos que puede usar el motor (PR 2b)
    read_at_utc: UtcTimestampMs,                 # la hora de su lectura de buoh_datasets
    sequences: {                                 # cada secuencia del motor, por su nombre; 64 como mucho
      sequence: nombre de secuencia, data: "ticks" | "candles" | "records",
      dataset_count: entero ≥ 0,                 # publicados en el entorno de la API
      from_utc: UtcTimestampMs | null,           # el primer y el último instante de sus datos
      to_utc: UtcTimestampMs | null,
      intervals: ResearchDatasets.sequences[].intervals   # sus tramos verificados, en orden
    }[]
  } | null                                       # sin la credencial, sin buoh_api_lectura o si falló
}
LaboratorySearches {                             # GET /api/v1/laboratorio/busquedas (F2.6b)
  searches: {                                    # 100 como mucho, de la más nueva a la más vieja
    search_id: SearchId, registered_at_utc: UtcTimestampMs,
    market: ResearchSearchSpec.market, windows: ResearchSearchSpec.windows,
    summary: { summary_id: SearchId, summarized_at_utc: UtcTimestampMs,
               outcome: "completed" | "interrupted", finalists: entero ≥ 0 } | null
  } [],                                          # cada búsqueda sale una vez
  truncated: booleano
}
LaboratorySearch {                               # GET /api/v1/laboratorio/busquedas/{id} (F2.6b)
  search_id: SearchId, registered_at_utc: UtcTimestampMs, spec: ResearchSearchSpec,
  summary: { summary_id: SearchId, summarized_at_utc: UtcTimestampMs,
             summary: ResearchSearchSummary } | null
}
LaboratoryReports {                              # GET /api/v1/laboratorio/informes (F2.6b)
  reports: { object_sha256: Sha256Hex, stored_at_utc: UtcTimestampMs } [],   # 104 como mucho, del más nuevo al más viejo
  truncated: booleano, too_many_objects: booleano   # con too_many_objects, reports vacía
}
LaboratoryReport {                               # GET /api/v1/laboratorio/informes/{id} (F2.6b)
  object_sha256: Sha256Hex, report: ResearchWeeklyReport | null   # null: no vale
}
LaboratorySearchBacktests {                      # GET /api/v1/laboratorio/busquedas/{id}/repeticiones?page=<n> (ADR-0032 §5)
  search_id: SearchId,                           # la búsqueda pedida, de la cuenta de la sesión
  page: 1..99999,                                # la pedida
  page_count: entero ≥ 1,                        # las páginas de 10 de backtest_count, una como mínimo
  backtest_count: entero ≥ 0,                    # las repeticiones de la búsqueda
  backtests: LaboratoryBacktestEntry []          # 10 como mucho, las de la página; vacía después de la última
}                                                # de la más nueva a la más vieja y, a igual hora, de la identidad mayor a la menor, cada una una vez y de la búsqueda, sin confirmation_id
LaboratoryConfirmationBacktests {                # GET /api/v1/laboratorio/busquedas/{id}/confirmacion/repeticiones?page=<n> (PR 3d2 de ADR-0033 §9)
  search_id, page, page_count, backtest_count, backtests,   # como LaboratorySearchBacktests
  confirmation_id: SearchId | null               # la confirmación de la búsqueda; null: no tiene, y la página va vacía
}                                                # cada una de la búsqueda y de su confirmación
LaboratorySearchConfirmation {                   # GET /api/v1/laboratorio/busquedas/{id}/confirmacion (PR 3d2 de ADR-0033 §9)
  search_id: SearchId,
  confirmation: { confirmation_id: SearchId, registered_at_utc: UtcTimestampMs,
                  spec: ResearchConfirmationSpec,
                  summary: { summary_id: SearchId, summarized_at_utc: UtcTimestampMs,
                             statistics: "consistent" | "inconsistent",
                             summary: ResearchConfirmationSummary } | null } | null   # null: no tiene
}
LaboratoryBacktestEntry {                        # una fila de research_backtests, sin su hash lógico
  backtest_id: SearchId, search_id: SearchId,
  confirmation_id: SearchId | null,              # desde el PR 3d2 de ADR-0033 §9: la que cita, o null
  strategy_version_id: VersionId,
  window: "train" | "validation",
  variant: "cost_scale_1.5" | "cost_scale_2" | "latency_0" | "latency_2000" | null,
  status: "completed" | "failed", error_code: código de BacktestResult | null,
  parity: "match" | "mismatch" | "not_compared",
  result_sha256: Sha256Hex,                      # el nombre de su BacktestResult en permanente/
  registered_at_utc: UtcTimestampMs
}
LaboratoryBacktest {                             # GET /api/v1/laboratorio/backtests/{id} (F2.7)
  backtest: LaboratoryBacktestEntry,
  spec: BacktestSpec | null, result: BacktestResult | null   # de permanente/; null: no vale
}
LaboratorySearchFinalists {                      # GET /api/v1/laboratorio/busquedas/{id}/finalistas (ADR-0027)
  search_id: SearchId,
  finalists: 0..1000, eligible: 0..1000,         # las del resumen y las que entran
  excluded: { not_registered, failed, mismatch, unreadable, few_trades: 0..1000 },   # suman con eligible
  shown: {                                       # las 5 que entran, o todas si entran menos, en su orden
    candidate_number: entero ≥ 0,
    backtest: LaboratoryBacktestEntry,           # validación, sin variante, completed y match
    result: BacktestResult,                      # al menos 30 operaciones
    spec: BacktestSpec | null, definition: StrategyDefinition | null   # null: no está o no vale
  } []
}
ResearchDatasets {                               # GET /api/v1/investigacion/datasets
  sequences: {                                   # por su nombre, sin repetir
    sequence: SequenceName, data: "candles" | "records" | "ticks",
    intervals: { first_log, last_log: 1..999999, dataset_count: entero ≥ 1,
                 from_utc: UtcTimestampMs | null, to_utc: UtcTimestampMs | null } []   # en orden
  } []
}
ResearchDatasetCoverage {                        # GET /api/v2/investigacion/datasets (precisión del PR de la agenda en ADR-0023 §14)
  sequences: {                                   # por su nombre, sin repetir
    …las de ResearchDatasets,
    last_in_interval: boolean,                   # su último dataset, en el orden del log, está en un tramo; false sin tramos
    last_published_at_utc: UtcTimestampMs        # cuándo se publicó ese dataset
  } []
}
ResearchSearchRegistration {                     # POST /api/v1/investigacion/busquedas, con ResearchSearchSpec
  search_id: SearchId, registered_at_utc: UtcTimestampMs,
  dataset_set_id: SearchId, dataset_set: ResearchDatasetSet,
  datasets: { dataset_id: DatasetId, sequence: SequenceName, log_number: 1 a 999 999,
              first_segment, last_segment: entero ≥ 0,   # su lugar en dataset_log_ranges
              manifest_key: clave de buoh-captura,
              manifest_document_sha256, manifest_object_bytes_sha256: SHA-256 } []   # los del conjunto, en su orden
}
ResearchSearch { …ResearchSearchRegistration, spec: ResearchSearchSpec }   # GET /api/v1/investigacion/busquedas/{id}
ResearchDatasetQuery {                           # el cuerpo de POST /api/v1/investigacion/datasets/seleccion (PR 1a de ADR-0033 §9)
  market: { symbol: uno de los ocho de StrategyDefinition, data: "ticks" | "deriv_candles" },   # el mercado tiene esos datos
  period: { from_utc, to_utc: UtcTimestampMs },  # [from_utc, to_utc), no vacío
  series: { symbol: uno de los ocho, sequences: SequenceName[] } []   # de 1 a 3; cada una con 1 a 8 secuencias, en orden y sin repetir
}
ResearchDatasetSelection {                       # su respuesta
  dataset_set_id: SearchId, dataset_set: ResearchDatasetSet,
  datasets: …los de ResearchSearchRegistration   # los del conjunto, en su orden
}
ResearchSearchSummaryRegistration {               # POST /api/v1/investigacion/busquedas/{id}/resumen, con ResearchSearchSummary
  search_id: SearchId, summary_id: SearchId, summarized_at_utc: UtcTimestampMs
}
ResearchConfirmationRegistration {                # POST /api/v1/investigacion/confirmaciones, con ResearchConfirmationSpec
  confirmation_id: SearchId,                      # deriveResearchConfirmationId
  …los de ResearchSearchRegistration              # su búsqueda en velas y el conjunto de su serie de ticks
}
ResearchConfirmationSummaryRegistration {         # POST /api/v1/investigacion/confirmaciones/{id}/resumen, con ResearchConfirmationSummary
  confirmation_id: SearchId, summary_id: SearchId, summarized_at_utc: UtcTimestampMs,
  statistics: "consistent" | "inconsistent"       # los recalculados desde sus filas
}
ResearchBacktest {                                # el cuerpo de POST /api/v1/investigacion/backtests
  search_id: SearchId, backtest_id: SearchId,     # deriveBacktestId
  confirmation_id?: SearchId,                     # desde el PR 3b2 de ADR-0033, la de una versión en ticks
  result_sha256: Sha256Hex,                       # el nombre de su BacktestResult en permanente/
  parity: "match" | "mismatch" | "not_compared"
}
ResearchBacktestRegistration {                    # su respuesta
  search_id, confirmation_id?, backtest_id, result_sha256, parity,   # confirmation_id, si lo lleva el cuerpo
  window: "train" | "validation",
  variant: "cost_scale_1.5" | "cost_scale_2" | "latency_0" | "latency_2000" | null,
  status: "completed" | "failed", registered_at_utc: UtcTimestampMs
}
SearchId = "sha256:" y 64 cifras hexadecimales
VersionId = "sha256:" y 64 cifras hexadecimales   # deriveStrategyVersionId
SequenceName = 1 a 64 caracteres de A-Z, a-z, 0-9 y "_"   # como dataset_log_ranges.sequence
Código = 1 a 64 caracteres de A-Z, a-z, 0-9, "_", "." y "-"

Username = 3 a 32 caracteres de a-z, 0-9, "-" y "_"
LinkToken = 32 bytes en base64url sin relleno: 43 caracteres, con una sola escritura
```

- `ApiError` es el cuerpo de toda respuesta de error. No admite un mensaje, una traza ni otros campos: un error interno nunca sale con su mensaje. `request_id` es el UUID que la API genera para cada petición; nunca el que envía el cliente.
- La lista de códigos es cerrada (`API_ERROR_CODES`), y cada PR de ADR-0019 §14 suma los que produce. Es una unión por el código: solo `rate_limited` lleva los segundos que faltan, y solo `password_rejected`, `search_rejected`, `summary_rejected`, `backtest_rejected`, desde el PR 3 de ADR-0025, `freeze_rejected` y `decision_rejected` («Las rutas de la evaluación»), desde el PR 5 de ADR-0026, `action_rejected` («Las rutas de las señales»), y desde el PR 3b1 de ADR-0033, `confirmation_rejected` («Las búsquedas en velas confirmadas en ticks»), su motivo.
  - Del esqueleto (PR 2). `invalid_request`: la petición no cumple su contrato, por ejemplo con un parámetro de consulta que la ruta no admite, o el servidor HTTP la rechazó antes de llegar a una ruta. `not_found`: ninguna ruta atiende ese método y esa dirección. `internal`: un fallo del servidor, también una respuesta que no cumple su contrato.
  - De los enlaces (PR 4a). `csrf_rejected` (403): una petición que cambia algo sin el `Origin`, el `Sec-Fetch-Site` o el `Content-Type` de la propia web. `invalid_link` (400): el enlace no existe, venció, ya se usó o lo anuló otro. `invalid_code` (400): el código no corresponde al último secreto TOTP del enlace. `password_rejected` (422): la contraseña nueva no cumple la política de ADR-0019 §1. `rate_limited` (429): hay que esperar. `not_ready` (503): faltan las migraciones de la API y, en las rutas de datos (F2.4), también la credencial de lectura. `postgres_unavailable` (503): PostgreSQL no responde.
  - De las sesiones (PR 4b). `unauthenticated` (401): la petición necesita una sesión y no la trae o no vale. `invalid_credentials` (401): el nombre, la contraseña o el código no valen, sin decir cuál. `credential_disabled` (403): la credencial está deshabilitada por sus 100 fallos, y solo lo recibe quien acierta la contraseña y el código.
  - De las lecturas de R2 (F2.4). `storage_unavailable` (503): el almacenamiento de objetos de la captura no responde o rechaza la lectura; desde el PR 3c de ADR-0023, también `buoh-investigacion`. En las rutas que leen R2, `not_ready` también dice que falta el token `api`.
  - De las rutas del motor de investigación (PR 3b de [ADR-0023](adr/0023-motor-de-investigacion.md) §14). `search_rejected` (422): los datasets no dan la serie de la búsqueda, con su motivo (más abajo). `limit_reached` (429): la cuenta ya registró sus 20 búsquedas del día UTC, sin espera, porque puede pasar de la hora. En esas rutas, `unauthenticated` es una credencial del motor que falta o no vale, sin decir por qué; `csrf_rejected`, una petición con `Origin`; y `rate_limited`, más de 60 peticiones en un minuto de la credencial o la dirección en su límite de fallos (ADR-0023 §5).
  - Del resumen de una búsqueda (PR 3c de ADR-0023 §14). `summary_rejected` (422): el resumen no es el de su búsqueda, la búsqueda ya tiene otro o sus listas no están en `buoh-investigacion` como dice, con su motivo (más abajo).
  - De la repetición de una finalista (PR 5a de [ADR-0024](adr/0024-semantica-del-backtest.md) §12). `backtest_rejected` (422): el backtest no es de una finalista de la búsqueda, con su serie y sus ventanas, ya está registrado de otra forma, o su `BacktestSpec` o su resultado no están en `permanente/` como dice, con su motivo (más abajo). `limit_reached` (429) es también la cuenta con sus 500 repeticiones del día UTC.
  - De la confirmación en ticks de una búsqueda en velas (PR 3b1 de [ADR-0033](adr/0033-busquedas-en-velas-hasta-shadow.md) §9). `confirmation_rejected` (422): la API no registra la confirmación o su resumen, con su motivo («Las búsquedas en velas confirmadas en ticks», «Las rutas»). Cada confirmación cuenta en las 20 búsquedas del día UTC de `limit_reached`.
- `ApiHealth` es la respuesta de `GET /api/salud`, la ruta de salud de Render, cuando el proceso responde y tiene sus migraciones.
- `LinkSecret` es la respuesta de `POST /api/v1/enlace/secreto`: un secreto TOTP nuevo para el enlace, una sola vez, que anula el anterior del mismo enlace (ADR-0019 §3). Su URI repite exactamente el usuario y el secreto: el esquema runtime lo comprueba, el JSON Schema del OpenAPI no.
- `LinkUseRequest` es el cuerpo de `POST /api/v1/enlace`. La contraseña se rechaza en el contrato si no es texto Unicode bien formado, porque un sustituto suelto se convertiría en otro carácter al pasar a UTF-8; su política la decide después la API, con su motivo.
- `SessionLoginRequest` es el cuerpo de `POST /api/v1/sesion` (PR 4b). Si el nombre, la contraseña y el código valen, la respuesta es 201 con `SessionInfo` y la cookie `__Host-Http-buoh_sesion` (ADR-0019 §2). `SessionInfo`, el cuerpo del inicio de sesión y de `GET /api/v1/sesion`, lleva solo el token CSRF, que la web manda en `X-CSRF-Token` en cada petición que cambia algo; el identificador de la sesión no sale del `Set-Cookie`. Los cierres, `DELETE /api/v1/sesion` (la actual) y `DELETE /api/v1/sesiones` (las demás), llevan el cuerpo vacío `EmptyRequest` y responden `SessionsClosedResult`. `GET /api/v1/auditoria` responde `AuditEvents`, solo con las entradas de la cuenta de la sesión, de la más nueva a la más vieja.
- `AccountPreferences` es la respuesta de `GET /api/v1/preferencias` y de `POST /api/v1/preferencias` (F2.4, [ADR-0019](adr/0019-api-cuentas-y-auditoria.md) §7), con sesión: las preferencias de la cuenta de la sesión. En la Fase 2 solo el tema de la web, `night` o `day`, que la web pone como `data-theme="noche"` o `"dia"`; sin ninguno guardado, `night`. `PreferencesRequest`, el cuerpo de `POST`, lleva el tema que se guarda (`THEMES`).
- `DataHealth` es la respuesta de `GET /api/v1/datos/salud` (F2.4, [ADR-0019](adr/0019-api-cuentas-y-auditoria.md) §8), con sesión: la salud de los datos, la última observación que guardó `buoh-operaciones` en el log activo, con la hora en que la guardó (`observed_at_utc`), para que se vea su frescura. La API no ejecuta `data:health`. `log` es el número del log activo, o `null` si no hay ninguno, y entonces tampoco hay observación: el esquema runtime lo comprueba, el JSON Schema del OpenAPI no. `observation` es `null` si el log activo todavía no tiene ninguna, como justo después del corte semanal, y si la última falló, una anterior que terminó no la sustituye. `completed` lleva el `HealthReport`, con sus reglas, que puede no ser `healthy`, y las alertas que dejó `data:health` en stderr, con su evento y su motivo saneados, como las guarda `buoh-operaciones`: son la causa de un `paused` o un `failed` cuando no pudo observar el log, como `data_health_storage_unavailable`. `failed` lleva el motivo saneado por el que no se pudo observar, como `child_timeout`, `health_command_failed` o un SQLSTATE, y `code`, con `health_command_failed`, el código de la línea de error de `data:health`, como `ConfigError`, o `null`. Nunca un mensaje.
- `DataChart` es la respuesta de `GET /api/v1/datos/grafico` (F2.4, [ADR-0019](adr/0019-api-cuentas-y-auditoria.md) §8), con sesión: el gráfico de `symbol` en las últimas `hours` horas del log activo de su secuencia ([ADR-0021](adr/0021-mercados-reales-y-fuentes-de-investigacion.md) §1), de `from_utc` a `to_utc`, la hora de la lectura. `DataChartQuery` admite solo `hours`, de 1 a 24 escrito sin ceros delante, la ventana máxima (`DATA_CHART_MAX_HOURS`), y `symbol`, `R_100` o `frxXAUUSD` (`DATA_CHART_SYMBOLS`), por defecto `R_100`. La ventana del oro llega a 12 horas (`DATA_CHART_SYMBOL_MAX_HOURS`), y la respuesta de cualquier símbolo cumple la del suyo (`dataChartMaxHours`), o la máxima si no es uno de los dos. `log` cuenta desde 1 en cada secuencia. Cada tick es su distancia en milisegundos a `from_utc` (`offsets_ms`) y su cotización en decimal canónico (`quotes`), en la misma posición: uno por instante, en orden, dentro de la ventana. Si llegó más de uno en el mismo instante, cuenta el de menor `tick_fingerprint_sha256`. `log_started_at_utc` es la hora del primer evento del log: antes, la ventana no tiene datos de ese log, como justo después del corte semanal. Un hueco es un período sin ticks que el log registra, nunca la distancia entre dos ticks, del high-watermark + 1 ms al primer tick posterior − 1 ms, o sin fin (`to_utc` `null`) mientras no llega ninguno. `connection_lost` sigue a un cierre no pedido, y `history` dice qué trajo la historia: `recovered`, con los ticks que faltaban en `recovered_ticks`, que el gráfico no dibuja; `partial` o `unavailable`, sin resolver, con el motivo de su `event_gap_unresolved` en `reason`, y `partial` con los ticks que trajo; o `pending`, sin resultado todavía. `capture_stopped` sigue a un cierre pedido, como el de un despliegue: con reglas anteriores a las 5.0.0, su `history` es `not_requested`, porque no se recupera; en uno de reglas 5.0.0, desde el PR 2b2 de [ADR-0031](adr/0031-historia-de-las-paradas-previstas.md) §7, dice lo que trajo su historia, como el de `connection_lost`. Solo `capture_stopped` puede llevar `not_requested`. Van los que tocan la ventana, aunque empiecen antes, en orden de inicio. Las reglas entre campos (las horas enteras de la ventana, como mucho las de su símbolo, los ticks en orden y dentro de ella, lo que lleva cada clase de hueco y que sin log no hay datos) las comprueba el esquema runtime; el JSON Schema del OpenAPI, no.
- `DataCatalog` es la respuesta de `GET /api/v2/datos/catalogo` (F2.4, ADR-0019 §8), con sesión: la última versión del catálogo de Deriv en el log activo (ADR-0012 §7), con su número, la hora en que llegó, la release de esquemas con que se derivó, su `content_sha256` y sus entradas, las `DerivActiveSymbolEntry` de `SourceCatalogSnapshot` 2.0.0, en orden de símbolo y con los nombres y valores oficiales. De una versión 1.0.0 guardada, la API da sus entradas sin `underlying_symbol_type`, y su `content_sha256`, el de la versión guardada. Antes de esa precisión era `GET /api/v1/datos/catalogo`, con el campo: quitarlo es un cambio incompatible, que lleva el mensaje a `/api/v2/`, y la ruta de `/api/v1/` ya no existe. El número cuenta desde 1 en cada log. `catalog` es `null` si el log activo todavía no tiene ninguna versión, sin mirar la del log anterior, y siempre que `log` es `null`.
- `DataDatasetSummaries` y `DataDatasetsPage` son las respuestas de `GET /api/v3/datos/datasets` y de `GET /api/v3/datos/datasets/{sequence}?page=<n>` (PR 5 de [ADR-0032](adr/0032-pantallas-mas-ligeras.md) §2), con sesión: los datasets publicados de Deriv del entorno de la API en `buoh_datasets`, para la sección Datos, cada uno por su publicación activa, agrupados por la secuencia de su log (`dataset_log_ranges.sequence`; [ADR-0021](adr/0021-mercados-reales-y-fuentes-de-investigacion.md) §5), para que los de los lotes no tapen los de la captura en vivo. Sustituyen a `DataDatasets` de `GET /api/v2/datos/datasets`, que traía hasta 200 de cada secuencia, con sus páginas por `?before=`: es un cambio incompatible, y la ruta de `/api/v2/` ya no existe (ADR-0019 §6). `DataDatasetSummaries` es el resumen de cada secuencia con algún dataset, por su nombre, en el orden de las unidades UTF-16 y sin repetir, sin los datasets: cuántos tiene, cuándo se publicó el último y, por la última verificación de cada modo de cada uno, cuántos pasaron los dos (`verified_count`), cuántos fallaron alguno (`failed_count`) y cuántos quedan, porque esperan un modo o terminaron sin resultado sin que falle ninguno (`pending_count`), que suman `dataset_count`; y cuántos tienen alguna incidencia (`with_incidents_count`). `DataDatasetsPage` es una página de 20 (`DATA_DATASETS_PAGE_SIZE`) de una secuencia, por `published_at_utc` y, a igual hora, por `publication_id`, de mayor a menor, con su número, cuántas páginas hay (una como mínimo) y cuántos datasets tiene la secuencia, contados en la misma consulta que la página. Cada página tiene 20, salvo la última, que tiene los que quedan, y una página después de la última va vacía, con los mismos totales, para que la web vaya a la última. Una secuencia sin datasets publicados es 404 `not_found`, y una página que no es un número de 1 a 99 999 o una secuencia que no es `SequenceName`, 400 `invalid_request`. De cada dataset, su identificador y su publicación; su fuente, sus símbolos, su período y sus conteos, los de su `DatasetManifestCore`, con sus reglas y su perfil; su log y sus segmentos, y cómo terminó, de `dataset_log_ranges` (`clean`: sin continuidad pendiente ni `connection_lost` abierta); sus incidencias por tipo y gravedad, que suman `incident_count`; y la última verificación de cada modo de esa publicación (`verify_only` y `recompute`, ADR-0020 §8), o `null`. Una verificación `passed` no lleva código, una `failed` lo lleva, y una `incomplete` lleva el de su última ejecución, si lo tiene. El período es `null` exactamente cuando no hay ticks. Las incidencias admiten todos los tipos de `DataQualityIncident` (`DataQualityIncidentType`), también `contract_rejected`, `candle_repeated` y `candle_missing`, que solo dan los esquemas 3.0.0 y 3.1.0 de los lotes, y `tick_gap`, que solo da el 3.1.0; `QualityIncidentType` no cambia, porque es también el de las `quality_flags` de `MarketTick` y `MarketCandle`. `batch` lleva lo que solo tiene un `DatasetManifestCore` 1.1.0, el de un dataset de los lotes: el período de sus velas, `null` exactamente cuando no hay velas, y cuántas velas, horarios, ofertas de contratos y cotizaciones tiene; con un core 1.0.0 es `null`. Un dataset activo sin su fila de rango, de cualquier secuencia, hace que las dos respondan 500 `internal`, en lugar de omitirlo. Las reglas entre campos las comprueba el esquema runtime; el JSON Schema del OpenAPI, no. Los datasets no vencen (ADR-0020 §6).
- `DataEvents` es la respuesta de `GET /api/v2/datos/eventos` (F2.4, ADR-0019 §5 y §8), con sesión: los eventos de datos que guardan los logs que no han vencido y, desde el 6b de F2.4, las publicaciones de `buoh_datasets`, para la sección Auditoría, agrupados por la secuencia de su log (ADR-0021 §5). Las secuencias van por su nombre, en el orden de las unidades UTF-16, y solo está la que tiene algún log leído o algún evento. Los logs que se leen son los de R_100 (ADR-0019 §8), así que en las demás `logs` está vacía y sus eventos son las publicaciones de sus datasets. Desde el PR 5e de ADR-0021 sustituye a `GET /api/v1/datos/eventos`, que no nombraba la secuencia: es un cambio incompatible, y la ruta de `/api/v1/` ya no existe (ADR-0019 §6). Lo que sigue vale para cada secuencia. Son las versiones del catálogo, las publicaciones del entorno de la API, las incidencias del registro operativo (`persistence_unavailable` y `source_limit_exceeded`) y de las respuestas pedidas (`invalid_source_frame`), y las aperturas y resoluciones de las condiciones del registro operativo. Cada uno lleva el log donde está (una publicación, el de su dataset), su hora (`at_utc`: la de llegada del catálogo, la de la publicación, la de observación de la incidencia o la de la condición) y su fuente; cada incidencia, la evidencia de su `DataQualityIncident`, y cada condición, los campos de su `OperationalConditionEvent` salvo `cause_refs`. Son los `DATA_EVENTS_LIMIT` (200) más recientes como mucho, del más nuevo al más viejo, y `truncated` dice si quedaron fuera otros más viejos, así que solo puede ser `true` con la lista llena. `logs` son los logs leídos, de mayor a menor: cada evento que no es una publicación es de uno de ellos. Desde el 6b de F2.4, las publicaciones salen de `buoh_datasets` ([ADR-0020](adr/0020-datasets-vivos.md) §10), con el log de su dataset (`dataset_log_ranges`), que puede ser uno que ya no se lee. Una resolución lleva su motivo, una apertura no, y la clave de una condición empieza por su tipo. Los motivos son códigos saneados, nunca un mensaje. Las reglas entre campos las comprueba el esquema runtime; el JSON Schema del OpenAPI, no. Los eventos siguen en su log y se borran con él a los 30 días de su última escritura (ADR-0018 §7), salvo las publicaciones, que no vencen (ADR-0020 §6).
- `StrategyVersions` y `StrategyVersion` son las respuestas de `GET /api/v2/estrategias` y `GET /api/v1/estrategias/{id}` (PR 4 de [ADR-0022](adr/0022-modelo-de-estrategia.md) §13, con su §9 y §10), con sesión: las versiones de estrategia de la cuenta de la sesión, cada una con su definición y su último estado, y una de ellas, por su identidad, con los eventos de su ciclo de vida; 404 `not_found` si la cuenta no la tiene. Salen de las tablas append-only `strategy_versions` y `strategy_lifecycle_events` (migración `0007_estrategias.sql`), y vale el último evento de cada versión. `version_id` es la identidad de la definición (`deriveStrategyVersionId`). Una versión en `disabled` solo está en `draft`, `reviewed` o `retired`, y una en `shadow`, en `active`, `paused` o `retired`. Estas reglas entre campos las comprueba el esquema runtime, solo cuando no hay otro error; el JSON Schema del OpenAPI, no. Cada evento cita su entrada de auditoría (`audit_event_id`), que lleva los objetos afectados y el texto del propietario (ADR-0019 §5). La base comprueba además:
  - la identidad y las columnas de cada versión con su JCS, que su responsable es la cuenta, y que tiene su primer estado al terminar la transacción;
  - que la entrada de auditoría de cada evento existe y es de la misma cuenta;
  - que una versión en `disabled` sube la versión semántica respecto de la mayor de su familia en la cuenta, comparada por números, y que una en `shadow` viene de una de la misma cuenta en `disabled` y en `reviewed`, con la misma versión semántica, igual salvo `execution_mode` y `promoted_from`, y registrada no antes de su último evento;
  - los cambios de estado de ADR-0022 §10, con su autor: en `disabled`, `draft` del motor al registrarse, `reviewed` del sistema desde `draft`, `retired` del sistema desde `draft` (no pasa la revisión técnica, ADR-0025 §6) y de la cuenta desde `reviewed` (la rechaza, ADR-0025 §11); en `shadow`, `active` de la cuenta al registrarse (la promoción), `paused` de la cuenta o del sistema (la deriva, ADR-0025 §9) desde `active`, `active` de la cuenta desde `paused` o desde `active` (una reanudación; una detención del motor no se registra aquí, sino en el suyo, y la versión sigue en `active`, ADR-0026 §4), y `retired` de la cuenta desde las dos. `retired` es el último, y ningún evento va antes que el anterior ni que el registro de su versión;
  - que se escriben con `READ COMMITTED`: con otro aislamiento, la instantánea de la transacción no vería la escritura de otra que acaba de terminar, y la base la rechaza (`25000`).

  Los motivos de cada cambio, y qué escribe cada uno, llegan con sus escritores: la congelación del motor, la revisión técnica, la promoción y el rechazo en F2.8, las pausas, las reanudaciones y las retiradas en F2.9, y la pausa por deriva en F2.10. Hasta entonces, las tablas están vacías en producción, y las rutas devuelven una lista vacía. (Precisión del PR 4b de ADR-0025 §15.) Desde ese PR, la congelación del motor registra cada versión congelada en `disabled`, con su primer estado, `draft`, del motor, con el motivo `frozen` o `demonstration`, y su evaluación es la `evaluation_id` de su fila de `research_freezes` (migración `0010`), una por congelación. F2.8 decide también qué pasa con la versión congelada después de su promoción, si una se puede promover dos veces y si `promoted_from.evaluation_id` apunta a esa fila con una clave de la base, con el PR 7. La base no comprueba que el JCS sea canónico, la versión del UUID de un evento ni que una hora con su formato exista, como `2026-13-45T99:99:99.999Z`: una fila así deja en `internal` el detalle de su versión y, si es la versión o su último evento, también la lista de la cuenta, así que cada escritor valida antes con los contratos. Tampoco compara una hora con su reloj: un evento con una hora futura deja su versión sin poder cambiar de estado hasta esa hora, así que cada escritor usa el reloj de la API. Tampoco comprueba que `registered_at_utc` crezca con el orden de escritura, que la entrada de auditoría sea solo de ese evento ni que su acción sea la del cambio (ADR-0025 §12): lo comprueba cada escritor. (Precisión del PR de la marca de demostración.) La lista suma a cada versión `demonstration`, para que la web marque en ella una candidata de demostración y la versión de `shadow` que sale de ella ([ADR-0025](adr/0025-protocolo-estadistico.md) §11), y por eso pasa a `GET /api/v2/estrategias`; la de `/api/v1/` desaparece en el mismo commit, y las rutas de una versión siguen en `/api/v1/` (ADR-0019 §6). `demonstration` es la columna de su congelación en `research_freezes` o, en una versión de `shadow`, la de la congelada de la que viene (`promoted_from`), y es `false` en una versión sin congelación. El esquema no la compara con la de otra versión de la lista.
- **Las rutas del Laboratorio sobre el motor** (PR 6a de [ADR-0023](adr/0023-motor-de-investigacion.md) §14, con su §5, §7 y §10) van bajo `/api/v1/laboratorio/`, con sesión, y no aceptan la credencial del motor, como las demás de la web. Como la salud, renuevan la inactividad solo con el token CSRF. Las búsquedas son las de la credencial del motor de la cuenta de la sesión; el estado y los informes, del único motor del despliegue, los ve solo una cuenta que tuvo alguna vez esa credencial, y para otra la respuesta va vacía y un informe es `not_found` (ADR-0019 §4).
  - `LaboratoryEngine` es la respuesta de `GET /api/v1/laboratorio/motor`, que lee `buoh-investigacion` con el token `api-investigacion` (PR 6a de ADR-0023 §14; PR 2 de [ADR-0027](adr/0027-panel-del-motor.md) §9). Lista las carpetas de `estado/notas/` con un delimitador, 5000 como mucho, y deja fuera las que no se llaman por una hora UTC que existe (`AAAA-MM-DDTHH`, como la escribe el motor con su reloj) y, con `future_notes`, las que empiezan más de 5 minutos después de la hora de la API. De la carpeta más nueva lista sus objetos, 5000 como mucho, y de los nombrados por un SHA-256 toma el más nuevo por la hora en que lo guardó R2 y, con la misma hora, por su nombre, el menor, como el motor. Si no hay nota, o esa tiene más de 5 minutos en la hora de la API, lista también `estado/estados/` igual y toma el estado más nuevo; de los dos, se queda con el que guardó R2 más tarde, y con la nota si es a la misma hora. Lee solo ese objeto: como mucho tres listados y una lectura. Ese objeto decide: si no vale, `note` o `status` es `null`, sin buscar uno anterior. Vale si pesa 1 MiB como mucho, su nombre es el SHA-256 de sus bytes, sus bytes son el JCS de su documento, sin BOM, y el documento es un `ResearchEngineNote` o un `ResearchEngineStatus` con sus reglas («Investigación»). `latest` es `null` sin notas ni estados, que vencen a los 8 días (ADR-0023 §7), o con más objetos que el tope en un listado (`too_many_objects`). La lectura de R2 se guarda 20 segundos en memoria y la comparten las sesiones que la ven, también mientras no termina; una que falla no se guarda. `read_at_utc` es la hora de la API en que empezó esa lectura, para que la web diga desde cuándo no hay noticias comparándola con `written_at_utc` del documento, la hora del motor; `stored_at_utc` es la de R2 (`LastModified`), que en producción llega con milisegundos (PR 6b).
    `datasets` (PR 2b de ADR-0027 §9; su §1, punto 10) son los datos que puede usar el motor, leídos de `buoh_datasets` con `buoh_api_lectura` y la misma consulta que `ResearchDatasets`, sin R2. Van todas las secuencias que puede usar una búsqueda, por su nombre, también sin datasets. De cada una, `dataset_count` son sus datasets publicados en el entorno de la API; `from_utc` y `to_utc`, el primer y el último instante de sus datos, como en `ResearchDatasets`, `null` en una de registros o sin datasets; e `intervals`, sus tramos verificados, los mismos de `ResearchDatasets`, con sus reglas: dicen hasta dónde está verificada, y si un dataset sin verificar o un log que falta la cortan. Lo verificado no pasa de lo publicado, y cada tramo con instantes cae dentro de los de la secuencia. La lectura se guarda 5 minutos en memoria, aparte de la de R2, también la que falla, porque `buoh-operaciones` corre cada 5 minutos (ADR-0018 §11) y verifica una publicación por ejecución (ADR-0020 §8); `read_at_utc` es la hora en que empezó. `datasets` es `null` para una cuenta que nunca tuvo la credencial del motor, sin la credencial de `buoh_api_lectura` o si su lectura falló, y la nota se entrega igual; desde el PR 3b de ADR-0027 §9, una lectura que falla deja en el registro de la API la línea `api_laboratory_datasets_failed`, con el código o el nombre de su error, nunca su mensaje (ADR-0019 §11).
  - `LaboratorySearches` es la respuesta de `GET /api/v1/laboratorio/busquedas`: las búsquedas registradas de la cuenta, de la más nueva a la más vieja por su hora de registro y, con la misma hora, por su identidad, 100 como mucho, con su mercado, sus ventanas y, si lo tiene, la identidad, la hora, el resultado y el número de finalistas de su resumen, y `truncated` si quedaron fuera otras más viejas.
  - `LaboratorySearch` es la respuesta de `GET /api/v1/laboratorio/busquedas/{id}`: la búsqueda, con su especificación registrada y su resumen, si lo tiene. `search_id` es la identidad de la especificación, y `summary_id`, la del resumen, que es de la búsqueda. Una búsqueda que la cuenta no tiene es `not_found` (404).
  - `LaboratoryReports` es la respuesta de `GET /api/v1/laboratorio/informes`: los objetos de `permanente/informes/` nombrados por un SHA-256, 5000 como mucho, por la hora en que los guardó R2, del más nuevo al más viejo y, con la misma hora, por su nombre, 104 como mucho, sin leerlos, y `truncated` si quedaron fuera otros más viejos. Con más objetos que el tope, va vacía, con `too_many_objects`.
  - `LaboratoryReport` es la respuesta de `GET /api/v1/laboratorio/informes/{id}`, con `{id}` el nombre del informe, 64 cifras hexadecimales: el objeto de `permanente/informes/` con ese nombre, que vale como un estado, con un `ResearchWeeklyReport` y sus reglas; si no vale, `report` es `null`. Sin el objeto, `not_found` (404).
  - Las búsquedas solo leen PostgreSQL; el estado y los informes, también R2, y sin el token `api-investigacion` responden `not_ready`. Un fallo de R2 es `storage_unavailable` (503). Una fila guardada que no cumple el esquema de su ruta es `internal`.
  - **Los backtests** (PR 6a de [ADR-0024](adr/0024-semantica-del-backtest.md) §12, con su §10) van igual y son las repeticiones que registró la credencial del motor de la cuenta de la sesión (`ResearchBacktestRegistration`, más abajo). Desde el PR 4 de [ADR-0032](adr/0032-pantallas-mas-ligeras.md) (§5), `LaboratorySearchBacktests` es la respuesta de `GET /api/v1/laboratorio/busquedas/{id}/repeticiones?page=<n>`, con `page` de 1 a 99999, sin ceros delante: una página de 10 filas de `research_backtests` de una búsqueda de la cuenta, de la más nueva a la más vieja por su hora de registro y, con la misma hora, por su identidad, la mayor primero, con su número, cuántas páginas hay, una como mínimo, y cuántas repeticiones tiene la búsqueda, contadas en la misma consulta. Cada página tiene 10, salvo la última, con las que quedan; una después de la última va vacía, con los mismos totales, y una búsqueda que la cuenta no tiene es `not_found` (404). Solo lee PostgreSQL. La lista de las 500 más nuevas, `GET /api/v1/laboratorio/backtests`, desapareció en el mismo commit. Cada fila cumple las reglas de su tabla: `error_code` exactamente en una fallida, y uno de los códigos de `BacktestResult` («Backtest»); una variante solo en la validación; y `not_compared` exactamente en las variantes y en las fallidas. `LaboratoryBacktest` es la respuesta de `GET /api/v1/laboratorio/backtests/{id}`, con `{id}` la identidad del backtest: su fila y, de `permanente/` de `buoh-investigacion`, su `BacktestSpec`, con el SHA-256 de esa identidad como nombre, y su `BacktestResult`, con `result_sha256`. Cada uno vale como un estado del motor, con 1 MiB como mucho y su contrato con sus reglas; si no vale o no está, es `null`. Los dos son del backtest: `backtest_id` es la identidad del `BacktestSpec`, con su `strategy_version_id`, y el resultado lleva su `backtest_id`, su estado y su código; uno válido que no lo es hace la respuesta `internal`, como una fila que no cumple su contrato. Una repetición que la cuenta no tiene es `not_found` (404), sin leer R2; sin el token `api-investigacion`, la respuesta es `not_ready`. Desde el PR 3d2 de [ADR-0033](adr/0033-busquedas-en-velas-hasta-shadow.md) §9, cada fila lleva `confirmation_id`, la confirmación que cita la repetición de la versión en ticks de una finalista, o `null`, y el detalle da también la de una confirmación. Las páginas de `…/repeticiones` son las de las finalistas de la búsqueda, sin `confirmation_id`; las de su confirmación van en `GET /api/v1/laboratorio/busquedas/{id}/confirmacion/repeticiones?page=<n>` (`LaboratoryConfirmationBacktests`), con las mismas reglas y la misma consulta, con su confirmación, o `null` y vacía si no tiene. `GET /api/v1/laboratorio/busquedas/{id}/confirmacion` (`LaboratorySearchConfirmation`) da la confirmación en ticks de la búsqueda, o `null`, con su especificación y su resumen, como los registró la API (`research_confirmations` y `research_confirmation_summaries`), con cómo quedaron sus estadísticos: su `confirmation_id` es la identidad de su especificación, que es de la búsqueda, y su resumen es de ella, con su identidad. Las dos rutas solo leen PostgreSQL, y una búsqueda que la cuenta no tiene es `not_found` (404).
  - **Las 5 finalistas** (PR 5b de [ADR-0027](adr/0027-panel-del-motor.md) §9, con su §6, «Las 5 finalistas»). `LaboratorySearchFinalists` es la respuesta de `GET /api/v1/laboratorio/busquedas/{id}/finalistas`: de una búsqueda de la cuenta con resumen, las finalistas de su resumen (`finalists`), cuántas entran (`eligible`), cuántas quedan fuera por cada motivo (`excluded`) y las 5 que entran con menor caída (`shown`). Una finalista entra si su repetición sobre validación, sin variante, está registrada `completed`, con la paridad en `match`, y su `BacktestResult` tiene al menos 30 operaciones, las de la muestra mínima de [ADR-0025](adr/0025-protocolo-estadistico.md) §4. Queda fuera `not_registered` sin esa repetición, `failed` si falló, `mismatch` si su paridad es `mismatch`, `unreadable` si su resultado no está en `permanente/` o no vale, y `few_trades` con menos de 30 operaciones. De una finalista con más de una repetición así cuenta la más nueva por su hora de registro, y la API lee como mucho 2000, de la más nueva a la más vieja. El orden es el de `compareLaboratoryFinalists`: la menor `max_drawdown.percent`, después el mayor `net_result_cents` y después el menor `candidate_number`. Cada una lleva su fila, su resultado, su `BacktestSpec` y su definición, de `permanente/estrategias/<sha256>` (PR 5a); los dos últimos son `null` si no están o no valen, con el techo de 1 MiB, su contrato con sus reglas y su nombre como el SHA-256 de su JCS, como el detalle de una repetición. El resultado es de su fila, con su identidad, su estado y su SHA-256; el `BacktestSpec`, con la identidad de la repetición y su versión de estrategia; y la definición, con esa versión como su identidad. La API lee R2 de cuatro en cuatro como mucho: el resultado de cada finalista que puede entrar y, de las que muestra, su `BacktestSpec` y su definición. Guarda en memoria, por su SHA-256, lo que usa de cada objeto: de un resultado, lo que lo ordena, y de las que muestra, sus documentos, también los que no están o no valen, con un tope de 2 MiB por proceso, por los bytes de su JCS; una lectura que falla no se guarda, y dos respuestas que piden a la vez el mismo objeto lo leen una vez. Cada finalista sale una vez, por su número: dos con la misma definición, que el resumen admite, comparten su repetición. Una búsqueda que la cuenta no tiene, o sin resumen, es `not_found` (404), sin leer R2; sin el token `api-investigacion`, `not_ready`, antes de leer PostgreSQL; y un fallo de R2, `storage_unavailable`. Nada de esto es evidencia: las cifras son de la repetición en el VPS.
- **Las rutas del motor de investigación** (PR 3b de [ADR-0023](adr/0023-motor-de-investigacion.md) §14, con su §4, §5 y §6) van bajo `/api/v1/investigacion/`, y desde el PR de la agenda también `GET /api/v2/investigacion/datasets`, con la credencial del motor en `Authorization: Bearer` y nunca con la cookie; las demás rutas no aceptan ese token. Rechazan una petición con `Origin`, no piden las condiciones de CSRF, comprueban la credencial antes de leer el cuerpo, que tiene 64 KiB como mucho, y esperan a las migraciones como las demás.
  - `ResearchDatasets` es la respuesta de `GET /api/v1/investigacion/datasets`: de cada secuencia que puede usar una búsqueda, con datasets publicados en el entorno de la API, la clase de sus datos y sus tramos. Un tramo son datasets verificados en los dos modos, seguidos desde el segmento 0 de su primer log y en logs consecutivos; un dataset sin verificar lo corta y deja fuera el resto de su log, porque la vista de cada instante deriva cada log desde su segmento 0 (ADR-0024 §4), y un log que falta también lo corta. Sus instantes son los de la hora de la fuente de sus ticks o el fin de sus velas de 1 minuto, su apertura y un minuto (ADR-0024 §4), y van en `null` en una secuencia de registros, cuyos datasets no los tienen en `buoh_datasets`. Las secuencias son las de ticks de R_100 y del oro, en vivo y de la historia (`R_100`, `frxXAUUSD`, `lotes_historia_r_100` y `lotes_historia_frxxauusd`), las de velas (`lotes_velas` y `lotes_historia_velas`) y las de registros (`lotes_cotizaciones` y `lotes_horarios`). (Precisión del PR de la agenda en [ADR-0023](adr/0023-motor-de-investigacion.md) §14.) `ResearchDatasetCoverage` es la respuesta de `GET /api/v2/investigacion/datasets`, con la misma credencial: la de `ResearchDatasets` y, de cada secuencia, si su último dataset publicado, en el orden de su log y de sus segmentos, está en un tramo, que es entonces el último (`last_in_interval`), y cuándo se publicó (`last_published_at_utc`). Con ellos, el motor ve lo que el conjunto pide a una secuencia anterior de una serie, que llegue a su último dataset, y a una de registros, que vaya entera en un tramo y que su último dataset se publicara en el final del período o después («El conjunto»). La ruta de `/api/v1/` sigue igual mientras el VPS del motor no instale la versión que lee la de `/api/v2/` ([ADR-0019](adr/0019-api-cuentas-y-auditoria.md) §6, precisión de ese PR).
  - `ResearchSearchRegistration` es la respuesta de `POST /api/v1/investigacion/busquedas`, cuyo cuerpo es un `ResearchSearchSpec` («Investigación»): 201 la primera vez y 200, con lo mismo, si la cuenta ya registró esa especificación, sin otra entrada de auditoría ni contar en el tope, aunque hayan cambiado los datasets. Lleva la identidad de la búsqueda, la hora del registro, su conjunto de datasets y, para que el motor los lea de `buoh-captura` y los compare (ADR-0023 §4), el manifiesto de cada dataset del conjunto, en su orden, de su publicación activa: su clave en el bucket y los SHA-256 de su documento canónico y de sus bytes. Desde el PR 4d2 de ADR-0023, cada manifiesto lleva también su lugar en `dataset_log_ranges`, su secuencia, que es la de su serie en el conjunto, su log y su primer y su último segmento, en orden, para que `apps/backtest` derive cada log desde su segmento 0 (ADR-0024 §4).
  - **El conjunto.** De cada secuencia de las series, por su nombre: en una de ticks o de velas, los datasets del único tramo que toca el período, desde el segmento 0 del log donde empieza el período (el del último dataset que empieza en él o antes) hasta el primero que llega a su final, aunque el período empiece después (ADR-0024 §4); en una de registros, todos sus datasets publicados, que tienen que ser un solo tramo desde el segmento 0 de su log 1: la búsqueda necesita el registro que valía al principio de su serie y, antes del paso de los lotes, el primero que se guardó, y como sus datasets no tienen instantes en `buoh_datasets`, la API no sabe qué registros caen en el período. Por eso el conjunto de una búsqueda crece con esas secuencias, sea cual sea su período: con las cotizaciones, unos 8 datasets al día ([ADR-0021](adr/0021-mercados-reales-y-fuentes-de-investigacion.md) §9), pasaría de los 10 000 en unos 3 años, y otra versión tendría que acotarlo. Tampoco puede fiarse del orden de su publicación, porque la cola de un log detenido puede publicarse después que el log siguiente ([runbook de ingesta](../operacion/runbook-ingesta-de-datos.md), «Logs detenidos»). El último, en el orden del log, tiene que haberse publicado en el final del período o después: uno publicado antes solo tiene registros de antes, y la cola de un log detenido publicada tarde no dice nada de los logs siguientes. Una historia de registros, `lotes_historia_horarios` o `lotes_historia_horarios_b`, que no recibe nada después de pedirse, no lo necesita: en su lugar, tiene que tener todos sus datasets, uno por día, 25 en la primera y 1 en la segunda (ADR-0021 §9, precisiones del PR de los horarios que faltan y del PR del horario del 2026-07-14). Cada serie lleva las cotizaciones y los horarios (`lotes_cotizaciones` y `lotes_horarios`), y puede llevar además esas dos historias. Las secuencias de datos de una serie, como la historia y la captura en vivo, se siguen sin hueco: en el orden de su primer instante, cada una termina en el último dataset publicado de su secuencia, y la siguiente empieza en el segmento 0 de su log 1, porque la historia llega hasta el primer tick en vivo (ADR-0021 §4). Los motivos de `search_rejected` son `sequence_unknown`, una secuencia que no es de las de arriba; `sequence_mismatch`, una serie sin ninguna secuencia con sus datos, con ticks de otro símbolo, con velas en una búsqueda de ticks o al revés, o sin las cotizaciones o los horarios; `datasets_not_covered`, una secuencia de ticks o de velas que no tiene un solo tramo en el período, una serie cuyos datos no lo cubren entero o tienen un hueco entre sus secuencias, o una de registros sin datasets, que no empieza en su log 1, con un dataset sin verificar o un log que falta en cualquier sitio, o, salvo en esas dos historias, cuyo último dataset, en el orden del log, se publicó antes del final del período, o, en ellas, sin todos sus datasets; y `too_many_datasets`, más de 10 000.
  - **Desde que se publica un dataset de las cotizaciones o de los horarios** (`lotes_cotizaciones` o `lotes_horarios`, que toda serie lleva enteros) **hasta que `buoh-operaciones` lo verifica** en los dos modos, de uno en uno y en cada ejecución, cada 5 minutos ([ADR-0020](adr/0020-datasets-vivos.md) §8, paso 7), toda búsqueda es `datasets_not_covered`, y el motor la vuelve a registrar después. Uno de esos datasets que termina `failed` o `incomplete` en su verificación, también por tres ejecuciones seguidas sin un resultado concluyente, detiene los registros hasta un despliegue de otro commit: entonces `buoh-operaciones` vuelve a verificar, una vez, cada modo cuya última verificación no pasó con otro código, y la API cuenta la última de cada modo (precisión del PR #170 de ADR-0020 §8). Si vuelve a fallar después de un commit que arregla su causa, la publicación puede estar mal escrita, y sustituirla no existe todavía. Lo mismo hace, hasta un despliegue de otro commit, un log de esas dos secuencias que no llega a publicar su primer dataset. En las de velas, que no van enteras, un dataset sin verificar solo corta su tramo, como en las de ticks.
  - **Lo que la API no sabe.** Si la historia está publicada entera hasta el primer tick en vivo: `buoh_datasets` no lo dice, y lo vuelve a comprobar el backtest (`series_not_contiguous`, ADR-0024 §4). Si a un log le quedaron segmentos sin publicar antes del siguiente, tampoco lo dicen los datos publicados, y el backtest lo trata como un intervalo sin datos registrados (precisión del PR 4b de ADR-0024 §12). Tampoco sabe hasta qué instante llegan los registros publicados de las cotizaciones y los horarios: un segmento abierto en el final del período puede cerrarse después de la última publicación. El backtest no rechaza ese hueco; se vería como cotizaciones de más de 1 hora o días con el horario desconocido (`schedule_unknown`, ADR-0024 §4).
  - `ResearchDatasetSelection` es la respuesta de `POST /api/v1/investigacion/datasets/seleccion` (precisión del PR 1a de [ADR-0033](adr/0033-busquedas-en-velas-hasta-shadow.md) §9), cuyo cuerpo es un `ResearchDatasetQuery`, de 64 KiB como mucho: el conjunto de datasets que la API registraría para una búsqueda con esas series, ese mercado y ese período, elegido con las reglas de «El conjunto», con su identidad (`deriveResearchDatasetSetId`) y los manifiestos de sus datasets, como en `ResearchSearchRegistration`, pero sin búsqueda ni hora. La API no lo guarda, no registra nada, no deja entrada de auditoría y no cuenta en el tope de las 20 búsquedas del día; solo cuenta en las 60 peticiones por minuto de la credencial. Una selección que los datasets no dan es `search_rejected` (422), con los mismos motivos que al registrar una búsqueda. Sirve para la medición de ADR-0033 §7, que lee los ticks del oro del período de una búsqueda en velas sin registrar una búsqueda en ticks, que entraría en la familia del oro (ADR-0025 §3). `ResearchDatasetQuery` y `ResearchDatasetSelection` tienen su JSON Schema en `packages/contracts/generated/json-schema/`, para el motor.
  - `ResearchSearch` es la respuesta de `GET /api/v1/investigacion/busquedas/{id}`: lo mismo que el registro, guardado, y la especificación registrada, para que el motor siga tras un reinicio. Solo de la cuenta de la credencial; si no la tiene, `not_found` (404). `{id}` es la identidad de la búsqueda, también con los dos puntos escritos `%3A`.
  - `GET /api/v1/investigacion/busquedas/{id}/resumen` (precisión del PR 4a de [ADR-0033](adr/0033-busquedas-en-velas-hasta-shadow.md) §9) da el `ResearchSearchSummary` registrado de una búsqueda de la cuenta, con el mismo JCS que guardó la API, sin leer R2 ni dejar entrada de auditoría: con él confirma el motor en ticks una búsqueda del oro en velas resumida antes, cuyo resumen ya no guarda, y lo comprueba con el SHA-256 que tiene en su registro del ciclo. Una búsqueda que la cuenta no tiene, o sin su resumen, es `not_found` (404).
  - `ResearchSearchSummaryRegistration` es la respuesta de `POST /api/v1/investigacion/busquedas/{id}/resumen` (PR 3c de ADR-0023 §14), cuyo cuerpo es un `ResearchSearchSummary` («Investigación»), de 64 KiB como mucho: la búsqueda, la identidad del resumen y la hora en que la API lo registró, con su entrada `research_search_summarized`. 201 la primera vez y 200, con lo mismo, si la búsqueda ya tiene ese resumen, sin otra entrada y sin leer R2. Una búsqueda que la cuenta no tiene es `not_found` (404), y sin el token `api-investigacion`, `not_ready` (503). Antes de registrarlo, la API comprueba con `researchSummaryMismatches` que es de su búsqueda y, de cada serie, en orden, su lista en `buoh-investigacion`, con su token de solo lectura (ADR-0023 §7): el manifiesto en `<location>/<manifest_sha256>`, de 1 MiB como mucho, cuyo SHA-256 es su nombre y que es un `ResearchCandidateList` en JCS, de la búsqueda, con el papel, el símbolo y las filas de su serie; y cada parte en `<location>/<object_sha256>`, con el tamaño de su manifiesto, leyendo solo su cabecera. No lee las filas. Los motivos de `summary_rejected` son `already_summarized`, la búsqueda ya tiene otro resumen; `summary_mismatch`, el resumen es de otra búsqueda, no tiene sus series en su orden o es de otra versión del motor; `list_missing`, un manifiesto que no está en su prefijo; `list_invalid`, uno de más de 1 MiB, cuyo SHA-256 no es su nombre o que no es un `ResearchCandidateList` válido en JCS; `list_mismatch`, uno de otra búsqueda, de otra serie o con otras filas; y `part_missing`, una parte que no está en su prefijo o tiene otro tamaño. Si R2 no responde, `storage_unavailable` (503). Las horas del resumen no se comparan con la del registro ni con el reloj de la API, porque las escribe el VPS: el contrato comprueba su orden y el tope de 48 horas. Con el tope de 64 KiB, un resumen con más de unas 500 finalistas no cabe. Un resumen lee hasta 3 manifiestos y 12 288 cabeceras, y uno rechazado se puede repetir dentro del límite de 60 peticiones por minuto: lo que eso cobraría R2 desde un VPS comprometido lo vigila la alerta de presupuesto de ADR-0023 §7.
  - `ResearchBacktestRegistration` es la respuesta de `POST /api/v1/investigacion/backtests` (PR 5a de [ADR-0024](adr/0024-semantica-del-backtest.md) §12, con su §6, §9 y §10), cuyo cuerpo es un `ResearchBacktest`, la repetición de una finalista en `apps/backtest`: la búsqueda, la identidad del backtest (`deriveBacktestId`), el SHA-256 de su `BacktestResult` y la paridad de sus decisiones con las de Python. El `BacktestSpec` no va en el cuerpo, que crecería con su serie, de hasta 10 000 datasets: está en JCS en `permanente/<SHA-256>`, con el SHA-256 de su identidad como nombre, y el resultado, en `permanente/<result_sha256>`. 201 la primera vez, con su entrada `research_backtest_registered`, y 200, con lo mismo, si la cuenta ya lo registró con la misma búsqueda, el mismo resultado y la misma paridad, sin otra entrada y sin leer R2; con otra, `already_registered`, porque cada backtest se registra una sola vez. Una búsqueda que la cuenta no tiene es `not_found` (404); una sin su resumen, que nombra sus finalistas, `search_not_summarized`; 500 repeticiones de la cuenta en el día UTC, `limit_reached` (429); y sin el token `api-investigacion`, `not_ready` (503). Comprueba, en este orden: el `BacktestSpec`, de 1 MiB como mucho, en JCS y con su contrato (`spec_missing` o `spec_invalid`); que su versión de la estrategia es una finalista del resumen (`not_a_finalist`); que cada secuencia de su serie es del conjunto de datasets de la búsqueda, con datasets de esa secuencia en su orden (`series_mismatch`); que su ventana está dentro de la de entrenamiento o de la de validación y sus indicadores empiezan dentro del período de la búsqueda (`window_mismatch`); que sus supuestos de ejecución son los de la búsqueda o, solo en la validación, los de una de sus cuatro variantes: `cost_scale` de 1,5 o de 2 con su latencia, o una latencia de 0 o de 2000 ms con `cost_scale` de 1 (`execution_mismatch`; con una búsqueda de 0 o de 2000 ms, esa variante es el mismo backtest que la validación sin variante, y se registra sin variante); el `BacktestResult`, de 1 MiB como mucho, en JCS y con su contrato (`result_missing` o `result_invalid`), de ese backtest y corrido en el VPS (`result_mismatch`); que la paridad es `match` o `mismatch` en uno terminado sin variante, y `not_compared` en una variante o en uno fallido (`parity_invalid`); y cada parte en `permanente/<object_sha256>`, con el tamaño de su manifiesto, leyendo solo su cabecera (`part_missing`). Si R2 no responde, `storage_unavailable` (503). La respuesta da la ventana, la variante, `null` sin ella, y el estado del resultado. Se guarda append-only en `research_backtests` (migración `0008_repeticiones.sql`), con el hash lógico del resultado (`deriveBacktestResultLogicalSha256`), el que compara la réplica de F2.8; el `BacktestSpec` y el resultado se quedan en `permanente/`. La API no recalcula nada: lo del VPS no es evidencia (plan de Fase 2, §4.7). Desde el PR 3b2 de [ADR-0033](adr/0033-busquedas-en-velas-hasta-shadow.md) §9, un cuerpo con `confirmation_id` es la repetición de la versión en ticks de una finalista de una búsqueda en velas, que se compara con su confirmación («Las repeticiones y la familia», en «Las búsquedas en velas confirmadas en ticks»); sin él, la ruta y su respuesta no cambian.

- **Las rutas de la evaluación** (ADR-0025 §3, §5 y §11; PR 3 de su §15, con los contratos de «Evaluación»; las rutas, con los PR 4a, 4b y 7):
  - `GET /api/v1/investigacion/familias/{busqueda}`, con la credencial del motor, como las demás rutas del motor: un `ResearchFamilyStats` de la búsqueda `{busqueda}` de la cuenta, o `not_found` (404). Desde el PR 3b2 de ADR-0033 §9, con la identidad de una confirmación de la cuenta, un `ResearchConfirmationFamily` («Las repeticiones y la familia»).
  - `POST /api/v1/investigacion/congelaciones`, con la credencial del motor: su cuerpo es un `ResearchCandidateFreeze`, y su respuesta, un `ResearchCandidateFreezeRegistration`, 201 la primera vez y 200, con lo mismo, si la cuenta ya registró esa congelación. Si no la registra, `freeze_rejected` (422) con su motivo (`RESEARCH_FREEZE_REJECTIONS`): `already_frozen`, `backtest_invalid`, desde el PR 3c1 de ADR-0033 §9 `confirmation_interrupted` y `confirmation_not_summarized` («Las búsquedas en velas confirmadas en ticks», «La congelación»), `demonstration_pending`, `family_blocked`, `family_pending`, `not_a_finalist`, `search_not_summarized`, `summary_mismatch`, `too_many_open` o `window_overlap`. Los cuatro de ADR-0025 §12 dejan su entrada `research_freeze_rejected`. (Precisión del PR 4b de ADR-0025 §15.) La ruta llega con ese PR: la API comprueba en el orden de ADR-0025 §5 y registra la versión en `draft`, con su registro previo; una definición que no es de la cuenta de la credencial, o cuyo `strategy_id` ya es de otra versión de la cuenta, es `invalid_request` (400); una búsqueda que la cuenta no tiene, o desde el PR 3c1 de ADR-0033 §9 una confirmación que cita y la cuenta no tiene o es de otra búsqueda, `not_found` (404); las 20 congelaciones de la semana UTC de la cuenta, de lunes a lunes (ADR-0023 §5), `limit_reached` (429), que la API cuenta después de las comprobaciones; y sin el token `api-investigacion`, que lee la repetición de la validación, `not_ready` (503).
  - `POST /api/v1/estrategias/{id}/decision`, con la sesión del propietario y las condiciones de CSRF: su cuerpo es un `StrategyDecisionRequest`, `approve` o `reject`, con su texto, que rechazar exige, y su respuesta, un `StrategyDecision`, con la versión de `shadow` que crea la aprobación. Si no la aplica, `decision_rejected` (422) con su motivo (`STRATEGY_DECISION_REJECTIONS`): `already_decided`, `evidence_pending`, `not_promotable` o `shadow_limit`. (Precisión del PR 7 de ADR-0025 §15.) La ruta llega con ese PR, con la respuesta 200, y renueva la inactividad de la sesión, también si no aplica la decisión, porque es una petición del propietario con el token CSRF (ADR-0019 §2). Una versión que la cuenta no tiene es `not_found` (404). La API comprueba en este orden y rechaza con el primer motivo: una versión de `shadow`, una retirada, en su revisión técnica o por un rechazo, o una congelada que ya tiene su versión de `shadow` ya están decididas (`already_decided`); una sin su prueba fuera de muestra todavía no tiene informe (`evidence_pending`); y aprobar pide una evaluación `passed` o `demonstration` (`not_promotable`) y menos de 10 versiones de `shadow` sin retirar en la cuenta (`shadow_limit`, `SHADOW_VERSIONS_MAX`). Rechazar se aplica con cualquier evaluación terminada. Aprobar registra la versión de `shadow`, igual a la congelada salvo `execution_mode` y `promoted_from`, con la versión y la evaluación de su informe, en `active`, y la congelada sigue en `reviewed`; rechazar pasa la congelada a `retired`. Las dos van con la cuenta como autor, con el motivo `approved` o `rejected`, y con su entrada `strategy_promoted` o `strategy_rejected` («AuditEvent»).
  - `StrategyEvidence` es la respuesta de `GET /api/v1/estrategias/{id}/informe` (PR 7 de ADR-0025 §15), con sesión y sin renovar la inactividad sin el token CSRF, como las demás lecturas del registro: el informe de evidencia de una versión de la cuenta, con su identidad (`deriveEvidenceReportId`) y la hora en que terminó su prueba fuera de muestra, de `strategy_oos_tests` (migración `0012_pruebas.sql`), y la decisión del propietario, que se lee del registro de estrategias: la aprobación es la versión de `shadow` que sale de ella, con la hora y la entrada de su primer evento, y el rechazo, su evento `retired` de la cuenta. Sin informe, `evidence` y `decision` van en `null`; una versión que la cuenta no tiene es `not_found` (404). El esquema runtime comprueba que el informe es de la versión y cumple sus reglas, que `report_id` es su identidad y que la decisión es de la versión, solo con el informe y no antes que él.

- **Las rutas de las señales** (ADR-0026 §4 y §6; PR 5 de su §13, y desde el PR 7c, la de lo liquidado en `shadow`), en `packages/contracts/src/signals.ts`, con sesión, como las del registro de estrategias. Las cinco lecturas leen `buoh_senales` con `buoh_api_lectura`, que es miembro de `buoh_lectura` y tiene `SELECT` en sus tablas (ADR-0026 §10), y solo las versiones en `shadow` de la cuenta de la sesión, que da el registro de estrategias; sin esa credencial responden `not_ready` (503), y antes de que `buoh-operaciones` cree el esquema, su estado vacío. Como las demás lecturas, renuevan la inactividad solo con el token CSRF, y una fila guardada que no cumple su contrato es `internal`.

  ```text
  SignalsEngine = { read_at_utc, status: ShadowEngineStatus | null }      # solo con las versiones de la cuenta
  Signals = { read_at_utc, signals: SignalEvent[], truncated }             # 0..100
  StrategyEngineLog = { version_id, read_at_utc, rows: ShadowRegistryEntry[], truncated }   # 0..200
  SignalsEngineEvents = { events: ShadowRegistryEntry[], truncated }       # 0..200
  ShadowRegistryEntry = { strategy_version_id, chain_number, row_sha256, instant_utc } y, según kind:
    activation:          { lifecycle_event_id, indicators_from_utc }
    pause:               { lifecycle_event_id, cause: "drift" | "owner_pause" }
    resume, retirement:  { lifecycle_event_id }
    integrity:           { cause: "integrity_incident" | "log_not_derivable", failed_check: IntegrityCheck | null }
    engine_unavailable:  { unavailable_from_utc, unavailable_until_utc }
    entrar:              { purchase_utc, signal_expires_utc }
    salir:               { position_number }
    liquidar:            { cause: CloseCause, position_number, result_cents }
    omitir:              { cause: OmitCause, omitted: "entrar" | "salir", count, last_instant_utc }
    detener:             { cause: StopCause }
    reanudar:            { cause: "data_policy_met" | "owner_resume" }
  StrategyActionRequest = { action: "pause" | "resume" | "retire", text: OwnerText | null }
  StrategyAction = { version_id, action, event: StrategyLifecycleEvent }
  StrategyShadowReport = { version_id, read_at_utc, engine_version: "shadow-engine-1.0.0",   # desde el PR 7c
                           last_row_utc: UtcTimestampMs | null, results: ShadowResults | null, drift: ShadowDrift }
  ShadowResults = { from_utc, to_utc, execution: { latency_ms, cost_scale: "1" },
                    trade_count, trades_by_close_cause, net_result_cents, net_result_percent,
                    commissions_paid_cents, mean_quoted_payout_cents, max_drawdown, wins, losses,
                    hit_rate_percent, daily_sharpe, omitted_by_cause, stopped_ms_by_cause,
                    engine_unavailable_ms, estimated_positions, stale_quote_positions,
                    cost_assumption_positions, offer_assumption_positions }   # los campos de BacktestMetrics, con las causas de shadow
  ShadowDrift = { basis: { outcome: "computed" | "failed", code: DriftBasisFailure | null, computed_at_utc,
                           reference: { trades, decidable_ms, net_result_cents } | null } | null,
                  latest_test: { test_date, outcome: "no_drift" | "drift" | "failed", reason, code, completed_at_utc,
                                 statistics: { sample_from_utc, cutoff_utc, reference, shadow,
                                               frequency: { p_value, drift } | null,
                                               result: { permutations, at_or_below, drift } | null, levels } | null } | null,
                  tests, drift_pauses }
  ```

  - `SignalsEngine` es la respuesta de `GET /api/v1/senales/motor`: el último `ShadowEngineStatus` de `engine_status`, por su orden de escritura, con solo las versiones de la cuenta, o `null` si el motor todavía no guardó ninguno, y la hora de la lectura en la API, con la que la web dice hace cuánto lo guardó. Si el motor sigue también versiones de otra cuenta, `delay_ms` va en `null`, porque suma las decisiones de todas; `sequences` son las secuencias en vivo que lee el motor, que no son de ninguna cuenta. Lo da por al día si lo guardó hace como mucho 3 minutos (`SIGNALS_ENGINE_STATUS_FRESH_MS`): el motor guarda el de cada minuto cuando termina.
  - `Signals` es la respuesta de `GET /api/v1/senales`: las `SignalEvent` de las versiones de la cuenta, emitidas y omitidas, 100 como mucho, de la más nueva a la más vieja por `instant_utc`, a igual instante por la versión y, en una versión, por su número en la cadena, de mayor a menor; `truncated`, solo con la lista llena, si quedaron fuera otras más viejas; y la hora de la lectura. En una versión, el orden de la cadena es el de los instantes, así que la omisión de una señal pendiente, que va después de su `entrar`, está en la lista si lo está la señal que cita. Una señal emitida es vigente antes de su `expires_utc`, sin una omisión de la misma versión cuyo `entry` cite su `decision` y con su versión sin retirar, porque la retirada no deja esa omisión (ADR-0026 §6): la web lo cuenta cada segundo desde la hora de la lectura, y una vencida nunca es vigente (`F2-SIGNAL-001`).
  - `StrategyEngineLog` es la respuesta de `GET /api/v1/estrategias/{id}/registro`: el registro del motor de una versión de la cuenta, de la fila más nueva a la más vieja por su número, 200 como mucho, sin las entradas del paso del tiempo ni los registros de los lotes, que son la mayoría y no dicen nada al propietario; vacío en una versión congelada o que el motor todavía no sigue. Una versión que la cuenta no tiene es `not_found` (404). Cada fila es una `ShadowRegistryEntry`: su número y su hash en la cadena, su instante y lo que dice, sin las versiones, la calidad ni el dato que decidió; la fila entera sigue en `chain_rows`. `kind` es el `input` de un `ShadowInput` o la `decision` de un `ShadowDecision`, y la activación es la fila 0, y solo ella.
  - `StrategyShadowReport` es la respuesta de `GET /api/v1/estrategias/{id}/shadow` (PR 7c de ADR-0026 §13; `F2-POSITION-001`): de una versión en `shadow` de la cuenta, el instante de la última fila de su cadena, o `null` si el motor todavía no la sigue; lo que liquidó (`ShadowResults`), o `null` mientras el motor no pasa las primeras 00:00 UTC desde la activación; y su deriva. Una versión que la cuenta no tiene en `shadow` es `not_found` (404). El período va de la activación, la fila 0 de la cadena, a las 00:00 UTC del día de su última fila, sin incluirlas, el corte de la prueba diaria de la deriva; cuentan las filas y las posiciones de antes, cada posición con el instante de su `liquidar`. Sus cifras son las de `BacktestMetrics` que salen de lo que guarda el motor, con las causas de `shadow` y el acumulador del backtest, y con sus mismas reglas entre campos; la peor caída es la del resultado liquidado acumulado, tomado en cada liquidación desde 0 en la activación; una fila de omisiones cuenta entera, con su primera; el Sharpe diario (`daily_sharpe`, como el de `EvidenceReport`) cuenta cada día del período con horario en la cadena o con alguna liquidada; y `engine_unavailable_ms` es el tiempo de las faltas del motor dentro del período. La deriva es la de `0013_deriva.sql`: la base, con lo que espera de la validación y de la prueba fuera de muestra de la congelada, la suma de las operaciones de las dos, de sus horas en que podía decidir y de sus resultados, o su código si falló (`SHADOW_DRIFT_BASIS_FAILURES`); la última prueba diaria, con lo que comparó, sin las colas de la frecuencia; cuántas pruebas tiene; y cuántas veces la pausó la deriva (sus eventos `paused` del sistema con el motivo `drift`), nunca más que sus pruebas, porque la cola guarda cada pausa con su prueba `drift`. La última prueba y los dos conteos salen de una sola consulta, así que concuerdan. Con dos o más pausas, la web propone retirarla (ADR-0025 §9).
  - `SignalsEngineEvents` es la respuesta de `GET /api/v1/senales/eventos`, para la sección Auditoría (`F2-AUDIT-001`): las filas de las versiones de la cuenta que son activaciones, detenciones, vueltas, incidentes de integridad, faltas del motor y retiradas (`SIGNALS_ENGINE_EVENT_KINDS`), 200 como mucho, en el orden de `Signals`. Las pausas y las reanudaciones del propietario no salen aquí: están en su auditoría, y el motor las aplica con su detención o su vuelta.
  - `POST /api/v1/estrategias/{id}/accion`, con la sesión del propietario y las condiciones de CSRF: su cuerpo es un `StrategyActionRequest`, `pause`, `resume` o `retire`, con el texto del propietario, que reanudar y retirar exigen, y su respuesta, 200, un `StrategyAction`, con el evento del ciclo de vida que registra, de la cuenta: `paused` con el motivo `paused`, `active` con `resumed` y `retired` con `retired` (`STRATEGY_ACTION_EVENTS`), con su entrada de auditoría 1.4.0. Renueva la inactividad de la sesión, también si no aplica la acción. Una versión que la cuenta no tiene es `not_found` (404). Si no la aplica, `action_rejected` (422), con el primer motivo, en este orden (`STRATEGY_ACTION_REJECTIONS`): `not_shadow`, una versión congelada; `retired`; `already_paused`, pausar una que no está `active`; y, solo al reanudar, `engine_status_unavailable`, sin un último estado del motor de los últimos 3 minutos que nombre la versión; `integrity_pending`, con `integrity_incident` abierto y alguna comprobación que todavía no vuelve a pasar, o con un incidente de integridad de la versión que el motor escribió desde el principio del minuto de ese estado, que puede no haberlo visto (un incidente que el motor registra después de la petición y antes de aplicarla no lo ve la API, y desde el PR 7a lo conserva el motor al aplicarla: ADR-0026 §13, precisiones de los PR 5 y 7a); y `not_stopped`, una versión `active` sin ninguna causa de las que vuelven solo a mano (`SHADOW_MANUAL_STOP_CAUSES`, las de `EVALUATOR_MANUAL_STOP_CAUSES`) abierta. Reanudar sin `buoh_api_lectura` es `not_ready` (503); pausar y retirar se aplican igual. El motor aplica cada acción como una entrada cuando lee el registro, cada 10 s (ADR-0026 §2), y al reanudar el evaluador vacía todas las causas que vuelven solo a mano: por eso la API mira antes su estado. Desde el PR 7a, el motor vuelve a abrir `integrity_incident` por cada comprobación que no vuelve a pasar (ADR-0026 §13, precisión del PR 7a, «La reanudación»).

## `AuditEvent`

Decidido en [ADR-0019](adr/0019-api-cuentas-y-auditoria.md) §5 (F2.3). Desde el PR 3 de su §14 está en `packages/contracts/src/audit.ts`, con su JSON Schema generado (`audit-event`), y cada entrada se guarda en JCS en `buoh_api.audit_events`, que nadie modifica ni borra. Es una entrada de la auditoría: quién hizo qué, cuándo, por qué y sobre qué objetos. A diferencia de los mensajes de la API, es un documento guardado y lleva `schema_version`: cada incremento que suma acciones sube el minor (plan de Fase 2, §9), y una versión sin lector se rechaza. La 1.1.0, desde el PR 3a de [ADR-0023](adr/0023-motor-de-investigacion.md) §14, suma las acciones, el autor y las clases de objeto del motor de investigación (ADR-0023 §5), que existen desde ella. La 1.2.0, desde el PR 5a de [ADR-0024](adr/0024-semantica-del-backtest.md) §12, suma `research_backtest_registered` y sus clases de objeto, el backtest, su resultado y la versión de la estrategia, que existen desde ella. La 1.3.0, desde el PR 3 de [ADR-0025](adr/0025-protocolo-estadistico.md) §15, suma las siete acciones de la evaluación de F2.8 de su §12 (todas salvo `strategy_drift_detected`, que llega con F2.10), sus clases de objeto y los campos `code` y `text`, que existen desde ella. La 1.4.0, desde el PR 5 de [ADR-0026](adr/0026-motor-de-senales-shadow.md) §13, suma las tres acciones del propietario sobre una versión en `shadow` (ADR-0026 §4): `strategy_paused`, `strategy_resumed` y `strategy_retired`, que existen desde ella. La 1.5.0, desde el PR 7b de ADR-0026 §13, suma `strategy_drift_detected`, la pausa por deriva de [ADR-0025](adr/0025-protocolo-estadistico.md) §9 y §12, que existe desde ella. La 1.6.0, desde el PR 3b1 de [ADR-0033](adr/0033-busquedas-en-velas-hasta-shadow.md) §9, suma `research_confirmation_registered` y `research_confirmation_summarized` y sus clases de objeto, la confirmación y su resumen, que solo existen en ella. Lo de cada versión se acepta en las siguientes: las de F2.3, en las siete; las del motor de la 1.1.0, desde la 1.1.0; la de F2.7, desde la 1.2.0; las de F2.8, desde la 1.3.0; las de F2.9, desde la 1.4.0; y la de F2.10, desde la 1.5.0. La API escribe cada acción con la versión que la trajo.

```text
AuditEvent =
  schema_version: "1.0.0" | "1.1.0" | "1.2.0" | "1.3.0" | "1.4.0" | "1.5.0" | "1.6.0"
  audit_event_id: UuidV7
  occurred_at_utc: UtcTimestampMs
  account_id: UuidV7 | null              # la cuenta de la entrada; null solo en los agrupados
  actor: "account" | "operator" | "system" | "anonymous" | "research_engine"
  action: AuditAction                    # el discriminante: cada acción fija sus autores y motivos
  reason: …                              # un código, de la lista de su acción
  objects: AuditObject[]                 # en orden por kind y después por id, sin repetir
  request_id: UUID | null                # el de ApiError; null con la orden cuenta y en los agrupados
  failure_count: integer >= 1            # solo en los agrupados
  window_started_at_utc: UtcTimestampMs  # solo en los agrupados
  code: Code | null                      # solo en research_family_computed, strategy_reviewed y oos_test_completed
  text: OwnerText | null                 # solo en strategy_promoted y strategy_paused (o null) y en
                                         # strategy_rejected, strategy_resumed y strategy_retired (nunca null)

AuditObject = { kind: "account" | "credential" | "link" | "session" | "research_credential", id: UuidV7 }
            | { kind: "research_backtest" | "research_backtest_result" | "research_dataset_set"
                    | "research_search" | "research_search_summary" | "strategy_version"
                    | "evidence_report" | "research_candidate_freeze" | "research_search_statistics"
                    | "strategy_oos_result" | "strategy_pre_registration" | "strategy_replica"
                    | "strategy_rules"                                    # estas siete, desde la 1.3.0
                    | "research_confirmation" | "research_confirmation_summary",  # desde la 1.6.0
                id: "sha256:" + Sha256Hex }
```

| Acción | Autor | Motivos |
|---|---|---|
| `link_created` | `operator` | `enrollment`, `reset` |
| `link_used` | `anonymous` | `enrollment`, `reset` |
| `account_enrolled` | `anonymous` | `enrollment_link` |
| `credential_reset` | `anonymous` | `reset_link` |
| `credential_disabled` | `system` | `failure_limit` |
| `session_started` | `account` | `password_and_totp` |
| `login_failed` | `anonymous` | `invalid_credentials` |
| `login_failures` | `anonymous` | `unknown_username`, `disabled_credential`, `rate_limited` |
| `session_closed` | `account` con `logout`; `system` con `session_limit` | `logout`, `session_limit` |
| `sessions_closed` | `account` con `other_sessions`; `operator` con `operator_command`; `system` con `credential_reset` | `other_sessions`, `operator_command`, `credential_reset` |
| `research_credential_created` | `operator` | `created`, `replaced` |
| `research_credential_revoked` | `operator` | `revoked` |
| `research_search_registered` | `research_engine` | `registered` |
| `research_search_summarized` | `research_engine` | `completed`, `interrupted` |
| `research_backtest_registered` | `research_engine` | `completed`, `failed` |
| `research_requests_rejected` | `anonymous` | `address_not_allowed`, `limit_reached`, `rate_limited`, `revoked_credential`, `unknown_credential` |
| `research_family_computed` | `system` | `consistent`, `inconsistent`, `failed` (con `code` de `RESEARCH_FAMILY_FAILURES`) |
| `research_candidate_frozen` | `research_engine` | `frozen`, `demonstration` |
| `research_freeze_rejected` | `research_engine` | `already_frozen`, `family_pending`, `too_many_open`, `demonstration_pending` |
| `strategy_reviewed` | `system` | `passed`, `failed` (con `code` de `REVIEW_FAILURE_CODES`) |
| `oos_test_completed` | `system` | `passed`, `failed`, `not_validated` (con `code` de `NOT_VALIDATED_CODES`), `demonstration` |
| `strategy_promoted` | `account` | `approved`, con `text` o sin él |
| `strategy_rejected` | `account` | `rejected`, con `text` |
| `strategy_paused` | `account` | `paused`, con `text` o sin él |
| `strategy_resumed` | `account` | `resumed`, con `text` |
| `strategy_retired` | `account` | `retired`, con `text` |
| `strategy_drift_detected` | `system` | `frequency`, `result` |
| `research_confirmation_registered` | `research_engine` | `registered` |
| `research_confirmation_summarized` | `research_engine` | `completed`, `interrupted` |

- **Autor:** la cuenta de la sesión (`account`), la orden `cuenta` desde la consola de Render (`operator`), la propia API (`system`), quien todavía no tiene sesión (`anonymous`) o el motor de investigación con su credencial (`research_engine`). Con `account` o `research_engine`, `account_id` es esa cuenta, la de la sesión o la de la credencial.
- **Cuenta:** `account_id` es la cuenta de la entrada, la que la ve por la API (ADR-0019 §4). Solo los agrupados, `login_failures` y `research_requests_rejected`, pueden ir sin cuenta: los intentos con un nombre que no existe (`unknown_username`) y las peticiones con un token del motor que no existe (`unknown_credential`) nunca tienen cuenta; los que llegan a una credencial deshabilitada, y los demás rechazos del motor, también con un token revocado, siempre la tienen.
- **Objetos:** al menos uno, salvo en los agrupados, cada uno con su identificador UUIDv7 o, los de la investigación que no lo tienen, con el hash de su contenido sin clave: el conjunto de datasets (`deriveResearchDatasetSetId`), la búsqueda, cuyo identificador es el de su especificación (`deriveResearchSearchId`), así que un mismo objeto nombra las dos, y su resumen (`researchDocumentSha256`, con `sha256:`); y, desde la 1.2.0, el backtest, por su `BacktestSpec` (`deriveBacktestId`), su resultado (`sha256:` y el SHA-256 de su JCS) y la versión de la estrategia (`deriveStrategyVersionId`). Un token, un hash con clave o un nombre nunca son un objeto. Una entrada sin cuenta, que ninguna cuenta ve, no nombra ninguno, y una cuenta entre los objetos es siempre la de `account_id`, así que ninguna entrada de una cuenta nombra otra.
- **Agrupados:** `login_failures` cuenta los intentos fallidos de una ventana de 5 minutos, por clase y por cuenta (ADR-0019 §5): `failure_count` es su número y `window_started_at_utc` el principio de la ventana, que no es posterior a la entrada. `login_failed`, en cambio, es un solo intento fallido con una cuenta que existe. `research_requests_rejected` cuenta igual las peticiones de las rutas del motor que rechazan la credencial o un límite, por motivo y por credencial (ADR-0023 §5).
- **Los objetos del motor**, que solo nombran sus acciones, además de la cuenta: `research_credential_created`, su credencial y, con `replaced`, también la que anuló; `research_credential_revoked`, la credencial; `research_search_registered`, la búsqueda y su conjunto de datasets; `research_search_summarized`, la búsqueda y su resumen; `research_backtest_registered`, la búsqueda, el backtest, su resultado y la versión de la estrategia; y `research_requests_rejected`, con cuenta, la credencial del token, y sin ella, ninguno. La orden `cuenta` va sin petición, y el motor, con la suya. Una petición con un token que no existe es siempre `unknown_credential`, sin cuenta, también si la rechaza el límite por dirección (ADR-0019 §1): los demás motivos son siempre de un token que existe, con su cuenta y su credencial.
- **Los objetos de la evaluación** (desde la 1.3.0; ADR-0025 §12), además de la cuenta: `research_family_computed`, la búsqueda y, salvo con `failed`, sus estadísticos (`deriveResearchSearchStatisticsId`); `research_candidate_frozen`, la búsqueda, la congelación (`deriveResearchFreezeId`), la versión y su registro previo (`deriveStrategyPreRegistrationId`); `research_freeze_rejected`, la búsqueda y la huella de las reglas (`deriveStrategyRulesId`); `strategy_reviewed`, la versión, su réplica y su registro previo, sin la réplica si falla antes de correrla (`definition_mismatch` o `pre_registration_incomplete`); `oos_test_completed`, la versión y su resultado fuera de muestra, salvo con un código sin resultado (`NO_RESULT_CODES`); `strategy_promoted`, la versión congelada, la de `shadow` y el informe (`deriveEvidenceReportId`); y `strategy_rejected`, la versión y el informe. La réplica y el resultado fuera de muestra se nombran, como los demás, por `sha256:` y un SHA-256 sin clave; lo que resume cada uno lo guarda la API con ellos (ADR-0025 §10), y lo registran en ADR-0019 los PR 5a y 5b de ADR-0025. El sistema va sin petición, porque lo hace la cola (ADR-0025 §10); el motor y la cuenta, con la suya. `code` va solo con `failed` en los estadísticos y en la revisión técnica, y solo con `not_validated` en la prueba fuera de muestra, también si la versión tiene su resultado pero menos de 30 operaciones (`insufficient_sample`), una prueba por apuestas inválida (`betting_invalid`) o ninguna línea base (`baseline_unavailable`). `text` es el texto del propietario (ADR-0019 §5), de 1 a 1000 caracteres Unicode sin controles ni marcas de dirección, como la descripción de `StrategyDefinition`.
- **Los objetos de F2.9** (desde la 1.4.0; ADR-0026 §4), además de la cuenta: la versión en `shadow`, en las tres. Van con su petición, como la aprobación: las escribe `POST /api/v1/estrategias/{id}/accion` («Las rutas de las señales»), con el texto del propietario, que la reanudación y la retirada exigen.
- **Los objetos de F2.10** (desde la 1.5.0; ADR-0025 §9 y §12), además de la cuenta: la versión en `shadow` que pausa la deriva. Va sin petición, código ni texto: la escribe la cola de la API ([ADR-0019](adr/0019-api-cuentas-y-auditoria.md) §5 y §12, precisión del PR 7b de ADR-0026 §13).
- **Los objetos de la confirmación** (desde la 1.6.0; ADR-0033 §3 y §4), además de la cuenta: `research_confirmation_registered`, la confirmación (`deriveResearchConfirmationId`), su búsqueda en velas y el conjunto de datasets de su serie de ticks; y `research_confirmation_summarized`, la confirmación y su resumen (`researchDocumentSha256`, con `sha256:`). Van con la petición del motor («Las búsquedas en velas confirmadas en ticks», «Las rutas»).
- **Sin datos de la petición:** el contrato no tiene ningún campo para un secreto, una dirección IP, el navegador ni el nombre escrito en un intento fallido, y como objeto estricto rechaza cualquier campo de más.
- **Validación runtime:** el JSON Schema describe la forma de cada acción. Solo `auditEventSchema` comprueba el orden de los objetos, que haya al menos uno salvo en los agrupados y ninguno en una entrada sin cuenta, la cuenta de los objetos, la pareja de autor y motivo de los cierres, la petición de `sessions_closed`, las reglas de los agrupados, que lo del motor sea desde la 1.1.0, lo de F2.7 desde la 1.2.0, lo de F2.8 desde la 1.3.0, lo de F2.9 desde la 1.4.0, lo de F2.10 desde la 1.5.0 y lo de la confirmación de la 1.6.0, que las clases del motor y de la evaluación, también la versión de la estrategia, solo vayan en sus acciones, los objetos de cada una de esas acciones, y cuándo lleva `code`.
- **Persistencia:** la fila guarda el documento en JCS (`event_jcs`) con su identificador, su cuenta, su hora y su acción en columnas, y la base comprueba que esas columnas son iguales a los campos del documento (migración `0001_auditoria.sql` de `apps/api`).

## StrategyDefinition

Una estrategia como documento declarativo, sin código ([ADR-0022](adr/0022-modelo-de-estrategia.md) §1 a §7 y §9), en `packages/contracts/src/strategy-definition.ts` desde el PR 2 de su §13.

```text
strategy_schema_version: "1.0.0"            # la gramática
indicator_library_version: "1.0.0"          # la biblioteca de §3
strategy_id: string                         # la familia: [a-z0-9][a-z0-9_-]{2,63}, 3 a 64 caracteres
semantic_version: SchemaVersion           # cada número, de como mucho 9 cifras
responsible: UuidV7                         # el account_id de la cuenta responsable (ADR-0019 §4)
origin: { kind: "research_engine", search_id: "sha256:<Sha256Hex>", candidate_number: NonNegativeInteger }
description: string                         # 1..1000; ver «Texto libre»
market: { source: "deriv_options", symbol, data: "ticks" | "deriv_candles",
          quality_profile_id: string, quality_profile_sha256: Sha256Hex,
          timeframe: "tick" | "5s" | "15s" | "1m" | "5m" | "15m" | "60m" }
indicators: Indicator[]                     # 1..6
side: "up" | "down"
entry: { groups: Condition[][],             # 1..2 grupos de 1..3 condiciones
         hours_utc: entero[] | null,        # 0..23, en orden, de 1 a 23 horas
         weekdays_utc: entero[] | null }    # 0 (lunes)..6, en orden, de 1 a 6 días
exit: { conditions: Condition[] } | null    # 1..3; solo multiplicadores
contract: MultiplierContract | CallPutContract
position: { currency: "USD", initial_capital: "1000", stake: "10", max_drawdown_percent: Amount }   # un porcentaje
signals: { signal_expiry_ms: 1000..60000, min_seconds_between_entries: 0..86400,
           max_entries_per_day: 1..500 }    # el día es el UTC
data_policy: { max_data_age_ms: 1000..60000 }
execution_mode: "disabled" | "shadow"
promoted_from: { version_id: "sha256:<Sha256Hex>", evaluation_id: UuidV7 } | null
```

```text
Indicator: { indicator: "price" | "hour_utc" | "weekday_utc" }
         | { indicator: "return", n: 1..500 }
         | { indicator: "sma" | "ema" | "volatility" | "highest" | "lowest" | "zscore", n: 2..500 }
         | { indicator: "rsi" | "atr", n: 2..100 }
         | { indicator: "bollinger_pct", n: 2..500, k: "1" | "1.5" | "2" | "2.5" | "3" }
Condition: { left: índice de indicators,
             operator: "gt" | "gte" | "lt" | "lte" | "crosses_above" | "crosses_below",
             right: { kind: "indicator", index } | { kind: "constant", value: decimal } }
MultiplierContract: { contract_type: "MULTUP" | "MULTDOWN", multiplier: entero,
                      stop_loss: Amount | null, take_profit: Amount | null,
                      max_duration_ms: 1000..86400000 }
CallPutContract: { contract_type: "CALL" | "PUT", duration: { duration, duration_unit: "t" | "s" | "m" } }
```

- **Mercados.** Con `ticks`, R_100 y el oro (`frxXAUUSD`), los que se capturan en vivo; con `deriv_candles`, los siete de las velas de los lotes, desde 1 minuto. Solo una estrategia de `ticks` puede estar en `shadow` (ADR-0022 §2). Los multiplicadores y las duraciones de sube/baja son los de las cotizaciones de los lotes en cada mercado (ADR-0021 §3; `STRATEGY_MARKETS`, la misma lista que `quoteMarkets` en el worker), así que una duración se escribe como en ellas: 60 minutos es `{60, "m"}`, no `{1, "h"}`. Bitcoin y Ethereum no tienen sube/baja.
- **Indicadores y reglas.** Una condición nombra sus indicadores por su índice en `indicators`. Cada instancia se usa en alguna condición. Los dos lados de una condición tienen la misma unidad (§3); un nivel de precio (`price`, `sma`, `ema`, `highest` y `lowest`) no se compara con una constante, y las constantes de `rsi`, `hour_utc` y `weekday_utc` caben en su rango.
- **Una sola escritura.** Para que una misma regla no dé varias versiones por cómo se escribe, los indicadores, las condiciones de cada grupo y de `exit`, y los grupos van en orden ascendente de su JCS, en unidades UTF-16, sin repetirse (`duplicate_indicator` y `not_canonical`); una condición entre dos indicadores pone a la izquierda el que va antes en la lista, con el operador contrario si hace falta (`a gt b` se escribe así y no `b lt a`; `crosses_above` y `crosses_below` también se invierten, porque `crosses_below` es el espejo de `crosses_above`: antes `izquierda ≥ derecha` y ahora `izquierda < derecha`), y nunca compara uno consigo mismo. Un indicador igual al anterior da `duplicate_indicator`, y una repetición más lejos, que ya rompe el orden, `not_canonical`; y las constantes y los importes son `DecimalString` sin ceros finales en los decimales ni `-0`, las constantes de como mucho 40 caracteres. `Amount` es un decimal de 0,01 a 999 999,99, con como mucho dos decimales: un importe en USD, o un porcentaje en `max_drawdown_percent`. Las demás equivalencias, como dos constantes que dan el mismo binario64, no se detectan. Las comparaciones de los rangos son exactas, en decimal.
- **Texto libre.** `description` no admite caracteres de control, salvo el salto de línea. Tampoco admite los de dirección del texto (`Bidi_Control` de Unicode: U+061C, U+200E, U+200F, U+202A a U+202E y U+2066 a U+2069), que cambian cómo se ve en la web, ni sustitutos UTF-16 sueltos, que el JCS no admite (RFC 8785).
- **Contrato y posición.** `side` y el tipo de contrato van en la misma dirección (`MULTUP` y `CALL` suben). La apuesta es fija, 10 USD de un capital de 1000 USD (§5). El stop loss es menor que la apuesta, que se pierde entera antes; la caída máxima es como mucho el 50 %. En sube/baja, `exit` es `null`, y la señal vence antes que el contrato: con 5 ticks, como mucho 5000 ms, y con una duración de tiempo, antes de que se cumpla (§6).
- **Modo y promoción.** `execution_mode` es `disabled` o `shadow`: el modo más alto de la Fase 2. Solo una versión en `shadow` lleva `promoted_from`, con la versión congelada y su evaluación (§10), y siempre lo lleva. La forma de `origin`, el hash JCS de la `ResearchSearchSpec` y el número de la candidata (ADR-0023 §6), la de `evaluation_id` y el tope de 64 caracteres de `strategy_id`, que la congelación deriva de la búsqueda y del número (ADR-0023 §6) y tiene que caber, son supuestos del PR 2 de ADR-0022 que los contratos de la investigación y de la evaluación confirman o cambian con otra versión. Los de la investigación confirman la de `search_id`, que es `deriveResearchSearchId` («Investigación»).
- **Identidad.** El identificador de una versión es `sha256:` más el SHA-256 del JCS de la definición entera (`deriveStrategyVersionId`): cambiar cualquier campo, también la descripción, da otra versión (§9).
- **Errores.** `validateStrategyDefinition` devuelve la definición y su identificador, o la lista de sus errores, cada uno con un código de `STRATEGY_DEFINITION_ERROR_CODES`, la ruta del campo y un mensaje, en orden por su ruta, componente a componente (los índices por su número y antes que los nombres, los nombres en unidades UTF-16, y una ruta antes que las que la continúan), y después por el código. Una versión de la gramática o de la biblioteca que no conoce da solo `version_unsupported`. Una regla rota dos veces en el mismo sitio da un solo error, y una referencia fuera de la lista no da además el de los lados de la condición. Las reglas entre campos solo se comprueban con la forma correcta, también en `strategyDefinitionSchema`, el esquema runtime, que con la forma mal da solo sus errores de forma. Los mensajes no son contrato: los vectores fijan el código y la ruta.
- **Validación runtime:** el JSON Schema, que usa el motor de investigación (ADR-0023 §13), describe la forma. Solo el runtime comprueba lo que relaciona campos: el mercado y sus datos, la temporalidad, los multiplicadores y las duraciones, la dirección, que el sube/baja exista en el mercado y no tenga salida, las referencias, el orden y las unidades de las condiciones, los indicadores en orden y usados, el rango de las constantes, las ventanas en orden, el stop loss y la caída máxima, el vencimiento de la señal y la promoción. Los patrones usan `[0-9]` y no `\d`. Un validador de JSON Schema en Python, como `jsonschema`, los aplica con `re.search`, en el que `$` admite un salto de línea final: el runtime, que la API vuelve a aplicar, rechaza ese texto.
- **Vectores.** [`test-vectors/strategy-definition/v1`](../../test-vectors/strategy-definition/v1/) tiene definiciones válidas con su identificador, calculado fuera de `packages/contracts`, e inválidas con sus errores, escritos desde ADR-0022, y cubre cada código.

## DataViewEvent

Lo que da la vista de cada instante (`DataView`, `data-view-1.0.0`, en `packages/domain`) después de cada source event de un log ([ADR-0024](adr/0024-semantica-del-backtest.md) §2), en `packages/contracts/src/data-view-event.ts` desde el PR 3 de su §12. Es también cada línea de las partes que escribe `apps/backtest` para el motor (ADR-0024 §9). Su equivalencia con `deriveMarketData` y el pliegue la prueba el dominio (ADR-0024 §11), y esa prueba valida cada evento con este contrato.

```text
común: { schema_version: "1.0.0", dataset_id: DatasetId, segment_index: 0..999999,
         instant_utc: UtcTimestampMs }                    # el lugar en el log y el instante (§3)
tick:   { kind: "tick", observation_id: UuidV7, symbol, event_time_utc, quote_decimal: DecimalString,
          origin: el de MarketTick, tick_fingerprint_sha256: Sha256Hex,
          quality_flags: ("after_unrecorded" | "delivery_delayed")[],
          unrecorded_since_utc?: UtcTimestampMs | null }
health: { kind: "health", source_event_id: EventRef, report: HealthReport, connected_in_log: boolean,
          open_conditions: { condition_key: ConditionKey, condition_type, symbol | null }[],
          pending_continuity_symbols: string[] }
```

- **Marcas.** Un tick de la vista solo lleva `after_unrecorded` y `delivery_delayed`, en orden: los que llevarían `out_of_order`, `duplicate_exact` o `source_time_conflict` no se dan, y `event_gap_unresolved` no se añade (ADR-0024 §2). `unrecorded_since_utc` va solo, y siempre, con `after_unrecorded`: la hora de la fuente del último tick usado antes, que es anterior, o `null` en el primero del log.
- **Salud.** `open_conditions` va en orden de `condition_key`, cada clave de su tipo, y los tipos son los de `report.open_condition_types`; `pending_continuity_symbols` va en orden, sin repetir; y `report` cumple `HealthReport`.
- **Validación runtime:** el JSON Schema describe la forma; las reglas de los dos puntos anteriores, que relacionan campos, solo las comprueba el runtime.
- **Las partes para el motor** (precisión del PR 4b de ADR-0024 §12). NDJSON en gzip, una línea en JCS por evento, con los límites de las partes del resultado («Backtest»), escritas dataset a dataset; `segment_index` es el segmento del log, y el final de cada log va en sus propias partes.
- **El techo en las pruebas.** La prueba del techo de la vista (`packages/domain/test/data-view.test.ts`) tiene un plazo de 60 s: tarda unos 3 s en un runner rápido de CI, y el 2026-11-28, en uno lento, pasó de los 5 s por defecto.

## Backtest

Los contratos del backtest ([ADR-0024](adr/0024-semantica-del-backtest.md) §1, §6, §7 y §10), en `packages/contracts/src/backtest.ts` desde el PR 3 de su §12, todos en su versión `1.0.0`. Los importes van en centavos enteros, y los porcentajes y las fracciones, en texto con 6 decimales exactos (`Fixed6`, como `12.500000`, sin `-0.000000`): ninguna cifra usa binario64 (§10).

```text
BacktestSpec: {
  schema_version: "1.0.0",
  strategy_version_id: "sha256:<Sha256Hex>",           # deriveStrategyVersionId
  series: { sequence: [A-Za-z0-9_]{1,64}, dataset_ids: DatasetId[] }[],   # 1..8 secuencias
  indicators_from_utc, window_from_utc, window_to_utc: UtcTimestampMs,
  execution: { latency_ms: 0..5000, cost_scale: "1" | "1.5" | "2" },
  versions: { backtest: "backtest-1.0.0", data_view: "data-view-1.0.0",
              strategy_evaluator: "strategy-evaluator-1.0.0", strategy_host: "strategy-host-1.0.0" } }
Place: { sequence, log_number: 1..999999, observation_id: UuidV7, source_time_utc }   # un tick, o una vela por su apertura
BacktestDecision: { schema_version, decision_number, instant_utc, place: Place | null,
                    quality_profile_id, quality_profile_sha256 } y, según decision:
  entrar:   { cause: "entry_rule", place: Place, contract, stake: "10", purchase_utc, signal_expires_utc | null }
  salir:    { cause: "exit_rule", position_number }
  liquidar: { cause: CloseCause, position_number, contract, result_cents }
  omitir:   { cause: OmitCause, omitted: "entrar" | "salir", count: 1.., last_instant_utc }
  detener:  { cause: StopCause }
  reanudar: { cause: "data_policy_met" }
BacktestPosition: { schema_version, position_number, entry_decision_number, close_decision_number,
  contract, stake: "10", purchase_utc, entry: { place, price }, exit: { cause: CloseCause, place, price | null },
  result_cents, won: boolean | null,
  costs: { kind: "commission" | "payout", quoted, applied, basis: "quote" | "first_quote_backwards",
           quote: { sequence, log_number, observation_id, received_at_utc } },
  offer_basis: "offer" | "first_offer_backwards", estimated, liquidated_at_window_close, stale_quote }
BacktestResult: { schema_version, backtest_id: "sha256:<Sha256Hex>", status: "completed" | "failed",
  error_code: ErrorCode | null, metrics: Metrics | null,
  assumptions: { assumption, decisions }[] | null,
  parts: { part_class: "decisions" | "positions", part_index: 0..19, row_count: 1..50000,
           object_sha256, object_bytes: ..16 MiB, logical_sha256, logical_bytes: ..64 MiB }[],
  environment: { runner: "vps" | "api", node_version, cpu_model, packages: { name, version }[] } }
```

- **Causas** (`BACKTEST_STOP_CAUSES`, `BACKTEST_OMIT_CAUSES` y `BACKTEST_CLOSE_CAUSES`). `StopCause`: `connection_lost`, `data_stale`, `event_gap_unresolved`, `health_not_healthy`, `max_drawdown` y `pending_continuity`. `OmitCause`: esas, más `candle_incomplete`, `contract_not_offered`, `market_closed`, `max_entries_per_day`, `min_seconds_between_entries`, `schedule_unknown`, `signal_expired`, `signal_pending`, `stop_loss_below_minimum`, `take_profit_below_minimum` y `window_closing`. Las dos `…_below_minimum` son las de un stop loss o un take profit que Deriv no acepta (ADR-0022 §13, precisión del PR 3b). `CloseCause`: las de `packages/strategy-sdk`, `exit_rule`, `expiry`, `max_duration`, `stop_loss`, `stop_out`, `take_profit` y, desde su PR 3c1, `window_close`. Las causas de `shadow`, como `engine_unavailable`, son de su ADR.
- **Errores** (`BACKTEST_ERROR_CODES`): los de ADR-0024 §7 e `interrupted`, el de una unidad que termina con una señal o un reinicio (§9).
- **Identidad.** `deriveBacktestId` da `sha256:` y el SHA-256 del JCS del `BacktestSpec`, que es su `backtest_id`. `deriveBacktestResultLogicalSha256` da el hash lógico del manifiesto: el SHA-256 de su JCS sin `environment`, que queda fuera de la comparación (§7), ni `object_sha256` y `object_bytes` de sus partes, que son del gzip y cambian con el compresor aunque las filas sean las mismas. El manifiesto en JCS no pasa de 1 MiB (`BACKTEST_RESULT_MAX_BYTES`). (Precisión del PR 5c de ADR-0024 §12.) El hash lógico de las decisiones, el que compara la paridad con Python (ADR-0024 §9), es el SHA-256 del JCS de la lista de las partes `decisions` del manifiesto, en su orden y sin `object_sha256` ni `object_bytes`; uno `failed` no lo tiene. En Python lo dan `decisions_logical_sha256` y, de un manifiesto, `result_decisions_logical_sha256` (`research/python/buoh_research/decisions.py`).
- **Spec.** Las secuencias son las de `dataset_log_ranges`, en orden de nombre, con sus datasets en su orden; un dataset aparece una sola vez, y la serie tiene como mucho 10 000. `indicators_from_utc ≤ window_from_utc < window_to_utc`. Si la serie es continua lo comprueba el backtest (`series_not_contiguous`, §4).
- **Decisiones.** `decision_number` cuenta las filas desde 0. `place` es el dato que decidió, nombrado por su secuencia y su log, como en `dataset_log_ranges`, y no por su dataset, para que valga igual en `shadow`, que decide antes de que se publique el dataset (ADR-0026 §2 y §7); es `null` si decidió el paso del tiempo, la apertura o el cierre de la ventana, nunca en `entrar`. La secuencia y el log de cada dataset son los de `dataset_log_ranges`, que lleva el conjunto de datasets de la búsqueda (ADR-0024 §4), en TypeScript y en Python. `liquidar` repite el contrato de su posición (§10). Una fila `omitir` agrupa las omisiones seguidas de la misma decisión con la misma causa, con su número, su primer instante (`instant_utc`) y el último (§10). En `entrar`, la compra no es anterior al dato que decidió, y la señal vence después de la compra; con velas de Deriv, que entran sin latencia, `signal_expires_utc` es `null`.
- **Posiciones.** Un multiplicador paga comisión y un sube/baja cobra un pago; `applied` es el de `cost_scale` (§6): una comisión que no baja y un pago que no sube ni baja de la apuesta. Un multiplicador no vence, no lleva `won`, no pierde más que la apuesta y la pierde entera con `stop_out`; `stop_loss` y `take_profit` solo con el suyo en el contrato. Un sube/baja sale con `expiry` o `window_close`, y si pierde, pierde la apuesta. Solo un umbral exacto de una vela sale sin precio. `estimated` marca la posición y no la cierra: tras un intervalo sin datos registrados, la posición sigue con los ticks que llegan (precisión de ADR-0024 en ADR-0022 §7). `window_close` lleva `liquidated_at_window_close`, que también puede llevar un sube/baja con su vencimiento cumplido (`expiry`). La entrada no es anterior a la compra, ni la salida a la entrada, y la liquidación va después de la entrada. `stale_quote`: con `basis` `quote`, una cotización de más de 1 hora antes de la hora de la fuente de la entrada; con el supuesto, nunca.
- **Métricas** (§10). La muestra (`event_count`, `used_ticks`, `used_candles` y `days_with_data`); `trade_count`, que es el número de posiciones, y `trades_by_close_cause`; `net_result_cents`, la suma de `wins` y `losses`, y `net_result_percent`, sobre el capital de 1000 USD; `commissions_paid_cents` y `mean_quoted_payout_cents`, 0 y `null` sin operaciones; `max_drawdown`, con su `percent`, su máximo y su valle, o ninguno sin caída, y `recovery_ms`, `null` sin caída o sin recuperar; `exposure_percent` y `hit_rate_percent`, de 0 a 100, y `trades_per_day`; `wins` y `losses`, con su número, su suma, su media, su mediana y la mayor, `null` sin operaciones; `omitted_by_cause` y `stopped_ms_by_cause`; las posiciones estimadas, liquidadas al cerrar la ventana, con una cotización vieja y con un supuesto de costos o de contratos; y `dataset_incidents`, por `incident_type`. Las listas van en orden de su causa o su tipo, solo con los que se dieron. Una ganancia es un resultado positivo y una pérdida uno negativo. Las medias y las medianas se redondean al centavo, al par.
- **Supuestos** (`BACKTEST_ASSUMPTIONS`), los que usó la ventana, en orden, con las decisiones que se tomaron con cada uno (§4 y §6): `deriv_candles_decision_price`, entrar y salir con velas de Deriv al precio del instante de la decisión (§6); `first_offer_backwards`, los contratos del primer `ContractOffer` y los multiplicadores de la primera cotización o del primer rechazo, aplicados hacia atrás (§4); `first_quote_backwards`, el costo de la primera cotización, aplicado hacia atrás (§6); `history_profile`, la historia descargada, con su perfil equivalente y su instante, que es su hora de la fuente (§4); y `schedule_from_midnight`, el horario de cada día, y el del día siguiente, desde las 00:00 UTC antes del paso de los lotes (§4; precisión del PR 3c de ADR-0022 §13).
- **Qué mide cada cifra** (precisión del PR 4c de ADR-0024 §12). La muestra son los eventos que el anfitrión pasa al evaluador con la ventana abierta, sin su apertura ni su cierre; de ellos, los ticks y las velas de 1 minuto de Deriv; y los días UTC con alguno de los dos, por su instante. La peor caída se mide sobre el resultado acumulado más el del multiplicador abierto a su último precio, como la caída máxima del evaluador, al terminar cada registro con la ventana abierta y al cerrarla; su máximo es el último instante en que el resultado igualó o pasó el máximo anterior, y la recuperación va del valle al primer instante en que lo vuelve a igualar. La exposición va de la entrada de cada posición, el instante del registro con el que entra, a su liquidación. El tiempo detenida va de cada `detener` al `reanudar` o al `detener` siguiente, o al cierre de la ventana. Las comisiones son la suma de las aplicadas (`applied`) y el pago medio, la media de los cotizados (`quoted`), los dos redondeados al centavo al final. Las incidencias son las de todos los datasets de la serie, también las de la captura. Un supuesto se usó si estuvo en vigor en algún momento de la ventana, con el estado del evaluador después de cada evento que le pasó el anfitrión: el de los contratos y el de la cotización, según la última oferta y la última cotización; `history_profile`, si el perfil del último dato era el de la historia; `schedule_from_midnight`, en un día anterior al paso de los lotes; y `deriv_candles_decision_price`, siempre con velas de Deriv. Cada decisión, también cada omisión de una fila agrupada, cuenta en los que estaban en vigor al tomarla: con el estado del evento que la dio (`decisionEvents` del anfitrión) y con su propio perfil. [`test-vectors/backtest/v1`](../../test-vectors/backtest/v1/) fija las filas, las métricas y los supuestos para TypeScript, y las filas de las decisiones para Python (precisión del PR 5c de ADR-0024 §12).
- **Resultado.** Uno `completed` no tiene `error_code` y tiene métricas y supuestos; uno `failed` tiene su código y no tiene métricas, supuestos ni partes (§9). Las partes van primero las de decisiones y después las de posiciones, cada clase desde el índice 0, y todas tienen 50 000 filas salvo la última de su clase: así el reparto, y con él los hashes, es el mismo en cualquier máquina. El resultado tiene como mucho 1 000 000 de filas. El `failed` que escribe el motor cuando la unidad termina sin resultado (§9) lleva `runner: "vps"` y el entorno de la versión de `apps/backtest` que lanzó. `object_sha256` es el del objeto en gzip, que es su nombre (ADR-0023 §7), y `logical_sha256`, el de su NDJSON, una fila en JCS por línea. (Precisión del PR 4c.) El gzip puede tener varios miembros (RFC 1952 §2.2), como el que escribe `apps/backtest`, uno cada 256 KiB de NDJSON como mucho; las partes que cerró un backtest que falla después no las cita ningún manifiesto.
- **Validación runtime:** el JSON Schema describe la forma; las reglas entre campos de los puntos anteriores solo las comprueba el runtime. Las pruebas de `packages/contracts/test/backtest.test.ts` fijan los hashes con valores calculados fuera del paquete.
- **El evaluador** (`strategy-evaluator-1.0.0`, precisión del PR 3c de ADR-0022 §13, en sus partes 3c1, con `ticks`, y 3c2, con `deriv_candles`). Sus eventos y sus decisiones son tipos de `packages/strategy-sdk` (`EvaluatorEvent` y `EvaluatorDecision`), no contratos de este paquete: el anfitrión (`strategy-host-1.0.0`, PR 4a de ADR-0024 §12) los arma desde `DataViewEvent`, o desde las velas de Deriv, y los registros de los lotes, y el backtest (PR 4c) escribe cada decisión como `BacktestDecision` y cada posición como `BacktestPosition`. Además de las causas del backtest, da las de `shadow`: `detener` por `log_not_derivable`, `schema_incompatible`, `profile_mismatch`, `integrity_incident`, `owner_pause` y `drift`, que vuelven solo a mano, como `max_drawdown`; `reanudar` por `owner_resume`; y `omitir` por cualquiera de ellas o por `engine_unavailable`. Con velas de Deriv, `signal_expires_utc` es `null`, y un sube/baja cuya primera vela empezaría en su vencimiento o después queda omitido con `signal_expired`. Sin ninguna salud todavía, como en la historia descargada, que no tiene salud en vivo, la política solo mira la antigüedad de los datos (precisión del PR 4c de ADR-0024 §12). [`test-vectors/strategy-evaluator/v1`](../../test-vectors/strategy-evaluator/v1/) fija sus decisiones y su próximo plazo, y [`test-vectors/strategy-host/v1`](../../test-vectors/strategy-host/v1/), los eventos que le pasa el anfitrión, para TypeScript y para Python.

## Investigación

Los contratos del motor de investigación ([ADR-0023](adr/0023-motor-de-investigacion.md) §5, §6 y §10, con lo que les suma [ADR-0025](adr/0025-protocolo-estadistico.md) §2 y §3), en `packages/contracts/src/research.ts` desde el PR 3a de ADR-0023 §14, todos en su versión `1.0.0` salvo la nota de cada minuto, `ResearchEngineNote`, que es la `2.0.0` de `ResearchEngineStatus` ([ADR-0027](adr/0027-panel-del-motor.md) §2), y el informe semanal, que el motor escribe en su `1.1.0` desde el PR del informe semanal (ADR-0023 §14, precisión de ese PR), con la `1.0.0` todavía válida para los ya escritos. Salvo el conjunto de datasets, que compone la API, los escribe el VPS, así que son dato no confiable (ADR-0023 §5): solo códigos de listas cerradas, números, fechas UTC y hashes, sin texto libre salvo las versiones, los nombres de los paquetes y la CPU del entorno que pide el resumen (ADR-0023 §6) y el nombre de cada entrada de la agenda de la nota, con su patrón. La métrica va en millonésimas enteras, y sus sumas, en texto (`BigInt`), porque pasan de 2^53. `ResearchCandidateFreeze`, con los demás de la evaluación, está en «Evaluación».

```text
ResearchSearchSpec: {
  schema_version: "1.0.0",
  market: { source: "deriv_options", symbol, data: "ticks" | "deriv_candles",
            quality_profile_id, quality_profile_sha256 },          # los de StrategyDefinition
  grammar: { strategy_schema_version: "1.0.0", indicator_library_version: "1.0.0",
    timeframes: Timeframe[],                                       # en el orden de StrategyDefinition
    indicators: { indicator, n: { min, max } | null, k: K[] | null }[],   # por nombre
    max_indicators: 1..6, operators: Operator[], max_groups: 1..2, max_conditions_per_group: 1..3,
    constants: { indicator, min: Decimal, max: Decimal }[],        # por indicador
    sides: ("down" | "up")[], entry_hours: boolean, entry_weekdays: boolean,
    multiplier: { multipliers: entero[], stop_loss: { min, max: Amount } | null,
                  take_profit: { min, max: Amount } | null, max_duration_ms: { min, max },
                  exit_rules: boolean } | null,
    callput: { durations: { duration, duration_unit }[] } | null,
    max_drawdown_percent: Amount,
    signal_expiry_ms, min_seconds_between_entries, max_entries_per_day, max_data_age_ms: { min, max } },
  period: { from_utc, to_utc },                                    # la serie, con el arranque
  windows: { train: { from_utc, to_utc }, validation: { from_utc, to_utc } },
  series: { role: "market" | "shuffled" | "r_100", symbol, sequences: Sequence[],
            validation_finalists: 1..1000 }[],
  primary_metric: "daily_sharpe",
  methods: { random: { candidates },
             evolutionary: { generations, population, tournament_size, crossover_rate, mutation_rate },
             optuna: { sampler: "tpe" | "nsga2", objectives, structures, trials_per_structure, batch_size } },
  seed: "0".."18446744073709551615",
  execution: { latency_ms: 0..5000, cost_scale: "1", before_first_quote: "first_quote_backwards" },
  versions: { engine: SemVer, evaluator: SemVer } }
ResearchDatasetSet: { schema_version, series: { sequence, dataset_ids: DatasetId[] }[] }   # la forma de BacktestSpec.series
ResearchCandidateRow: { candidate_number, stage: "random" | "evolutionary" | "optuna",
  genome: entero[], duplicate_of: entero | null,
  train: { metric_micros, trade_count } | null, validation: { metric_micros, trade_count } | null }
ResearchCandidateList: { schema_version, search_id, role, symbol, row_count,
  parts: { part_index, row_count: 1..50000, object_sha256, object_bytes: ..16 MiB,
           logical_sha256, logical_bytes: ..64 MiB }[] }
ResearchSearchSummary: { schema_version, search_id, outcome: "completed" | "interrupted",
  started_at_utc, finished_at_utc,
  series: { role, symbol, evaluated: { random, evolutionary, optuna }, duplicates,
            validation_measurements, filters: { filter, passed }[],
            control: "approved" | "not_approved" | "not_computed" | null,
            list: { manifest_sha256, row_count, location: "permanente" | "temporal" },
            statistics: { train: Stats, validation: Stats } }[],
  finalists: { candidate_number, strategy_version_id }[], pbo: Fixed6 | null,
  environment: { python_version, engine_version, cpu_model, packages: { name, version }[] } }
Stats: { count, sum_micros: entero en texto, sum_squares_micros: entero ≥ 0 en texto }
ResearchEngineStatus: { schema_version, written_at_utc, engine_version,
  search: { search_id, started_at_utc, stage, role, candidates_evaluated } | null,
  candidates_per_hour, last_checkpoint_utc | null,
  last_update: { checked_at_utc, commit | null, result: "installed" | "unchanged" | "rejected" | "failed",
                 code: UpdateCode | null } | null,
  disk: { used_bytes, total_bytes }, memory: { anon_bytes, max_bytes },
  excluded_datasets: { dataset_id, code: ExclusionCode }[],
  errors: { code: EngineError, count, last_at_utc }[] }
ResearchEngineNote: { schema_version: "2.0.0", written_at_utc, engine_version,
  main: { last_at_utc, next_by_utc },
  search: { search_id, started_at_utc,
            phases: { phase: Phase, role: SeriesRole | null, started_at_utc }[],   # 1..18
            series: { role, budget, candidates_evaluated }[] } | null,          # 2..3
  candidates_per_hour, last_checkpoint_utc | null, last_update | null,
  disk, memory, excluded_datasets,              # como en ResearchEngineStatus 1.0.0
  agenda: { name, state: "running" | "next" | "waiting" | "done",
            reason: AgendaReason | null, search_id | null }[],                   # 0..64
  hourly: { at_utc, candidates, anon_bytes, disk_used_bytes }[],                 # 0..48
  errors: { code: EngineError, count, last_at_utc }[] }
ResearchEngineDiagnostic: { schema_version, written_at_utc, engine_version,
  versions: { current: Commit | null, installed: Commit[], in_use: Commit[] },
  units: { unit: VpsUnit, load_state, active_state, result, since_utc | null,
           restarts | null, exit_status: 0..255 | null, memory_bytes | null }[],
  disk: { used_bytes, total_bytes }, memory: { available_bytes, total_bytes },
  last_update: { checked_at_utc, commit | null, result, code: UpdateCode | null } | null,
  probes: { capture_delete: "denied" | "accepted" | "failed",
            permanent_rewrite: "locked" | "not_locked" | "no_object" | "accepted" | "failed" } }
ResearchWeeklyReport: { schema_version: "1.0.0", week: { from_utc, to_utc }, engine_versions: SemVer[],
  searches: { search_id, engine_version, symbol, data, status: "running" | "completed" | "interrupted",
              summary_sha256 | null, candidates_evaluated, finalists, controls: { role, result }[] }[],
  candidates_evaluated, controls: { engine_version, considered: 0..20, approved: 0..20, failing },
  parity_mismatch_versions: SemVer[], inconsistent_searches: SearchId[],
  patterns: { pattern, symbol, other_symbol | null, bucket | null, window, value: SignedFixed6, sample }[],
  proposals, not_live_findings: { search_id, candidate_number, strategy_version_id }[],
  not_found: { symbol, data }[] }
ResearchWeeklyReport 1.1.0: { schema_version: "1.1.0", la 1.0.0 con
  searches: { …, market_filters: { measured, filters: { filter: Filter, passed }[5] } | null }[],
  controls: { …, stopped_since_utc: UtcTimestampMs | null },
  parity_mismatches: { engine_version: SemVer, found_at_utc }[]       # en lugar de parity_mismatch_versions
  proposals: { search_id, candidate_number, strategy_version_id, demonstration, frozen_at_utc }[],
  not_live_findings: { search_id, candidate_number, strategy_version_id }[] }
```

- **La especificación.** Es lo que una búsqueda registra antes de mirar ningún resultado (ADR-0023 §6). Su identidad, `deriveResearchSearchId`, es `sha256:` más el SHA-256 de su JCS, y es la `search_id` del `origin` de cada candidata (`StrategyDefinition`): cambiar cualquier campo, también la semilla, es otra búsqueda. El mercado tiene esos datos (ADR-0022 §2), y con velas de Deriv las temporalidades empiezan en 1 minuto.
- **La gramática** es la parte de la de ADR-0022 que recorre la búsqueda. Cada indicador lleva el rango de su `n`, dentro del de la biblioteca, y `bollinger_pct` sus `k`; los que no tienen parámetro van con `null`. Las constantes son de indicadores de la búsqueda, nunca de un nivel de precio, y las de `rsi`, `hour_utc` y `weekday_utc` caben en su rango; los multiplicadores y las duraciones son los del mercado (`STRATEGY_MARKETS`), en su orden; el stop loss es menor que la apuesta de 10 USD, y la caída máxima, como mucho del 50 % (`F2-RESEARCH-001`). Los rangos son `{ min, max }` con `min ≤ max`, y los de decimales se comparan exactos, sin binario64.
- **La serie y las ventanas.** `period` es la serie entera, que empieza en el arranque de los indicadores (ADR-0023 §3), y dentro de ella van el entrenamiento y la validación, en ese orden y sin solaparse: `period.from_utc ≤ train.from_utc < train.to_utc ≤ validation.from_utc < validation.to_utc ≤ period.to_utc`.
- **Las series.** La del mercado, la barajada y, solo en una búsqueda de ticks del oro, la de R_100, en ese orden (ADR-0023 §6). Cada una nombra las secuencias de `dataset_log_ranges` que usa, en orden y sin repetir; la barajada, las del mercado, porque baraja sus retornos. `validation_finalists` es cuántas finalistas medirá en validación, y cuenta en su familia aunque mida menos (ADR-0025 §3).
- **Los métodos.** Las tres etapas con su presupuesto, y el tamaño de cada generación y de cada lote de Optuna, que no dependen de los procesos (ADR-0023 §6). TPE optimiza solo `daily_sharpe`; NSGA-II, también `max_drawdown`. La semilla es un entero de 64 bits sin signo. La búsqueda paga los costos de las cotizaciones (`cost_scale` 1), con la primera aplicada hacia atrás antes de que haya ninguna (ADR-0022 §5), y la latencia que registra.
- **El conjunto de datasets.** Lo que la API registra para la búsqueda, por secuencia, cada una con sus datasets en su orden, con la forma de `series` de `BacktestSpec` para que el motor copie de él la de cada backtest: como mucho 8 secuencias y 10 000 datasets, cada uno una sola vez. Cómo los elige la API lo fijan ADR-0023 §6 y ADR-0024 §4, con la precisión del PR 3b («Mensajes de la API», «El conjunto»). Su identidad es `deriveResearchDatasetSetId`.
- **Las listas.** Una por serie, con una fila por candidata en el orden de su número, desde 0, también las descartadas y las repetidas (ADR-0023 §6). Una fila no lleva `schema_version`, porque vale la de su manifiesto, y cada una son unos 100 bytes (ADR-0023 §12). `genome` son las elecciones de la gramática, en la codificación de la versión del motor. Una repetida nombra la anterior igual (`duplicate_of`) y no tiene mediciones; las demás tienen la de entrenamiento, y la de validación solo si fueron una finalista medida. `metric_micros` es la métrica principal en millonésimas, con el redondeo al par, y 0 con el Sharpe indefinido (ADR-0025 §2). El manifiesto nombra sus partes como el `BacktestResult`: todas de 50 000 filas salvo la última, que suman `row_count`. Su nombre en `buoh-investigacion` es su SHA-256 (`researchDocumentSha256`, sin `sha256:`), y no pasa de 1 MiB (`RESEARCH_DOCUMENT_MAX_BYTES`).
- **El resumen.** Una serie por cada una de su especificación, en su orden, con su lista: `row_count` son las evaluadas de las tres etapas más las repetidas; `statistics.train.count`, las evaluadas; y `statistics.validation.count`, las medidas en validación. Medir menos o más de lo registrado no es un error, porque la familia cuenta el mayor de los dos (ADR-0025 §3); `researchSummaryMismatches` comprueba que el resumen es de su búsqueda, con sus series en su orden y la versión del motor de su especificación. Los estadísticos son los suficientes de ADR-0025 §3, enteros exactos que cumplen `count · Σx² ≥ (Σx)²`, todos 0 sin mediciones. `filters` cuenta cuántas finalistas pasaron cada filtro de ADR-0025 §4 que depende de la candidata: desde el PR 6b de ADR-0025, en cada control con sus finalistas medidas en validación; en la serie del mercado va vacía, porque sus filtros salen de su repetición, después del resumen, y en un control sin calcular, también ([ADR-0023](adr/0023-motor-de-investigacion.md) §14, precisión del PR 6b de ADR-0025). Cada serie lleva el símbolo de su papel, como en la especificación. Un control lleva si aprobó alguna finalista medida, y la del mercado, `null`. Las listas de una búsqueda están en el mismo prefijo. Las finalistas son de la serie del mercado, medidas en validación, por su número y con `deriveStrategyVersionId`. `interrupted` es la búsqueda que llegó a su tope de 48 horas (ADR-0023 §6); el contrato comprueba solo que ninguna pasa de ahí. `environment` queda fuera de la comparación, como en `F2-BACKTEST-001`. Su identidad, la de su objeto en la auditoría, es `sha256:` más `researchDocumentSha256`.
- **El estado** de cada hora no cuenta nada posterior a su hora. Una versión instalada lleva su commit; un rechazo del actualizador, su código de commit no admitido (`checks_not_passed`, `not_first_parent_descendant` o `not_merged_by_owner`), tras el que no vuelve a actualizarse solo (ADR-0023 §9); y un fallo, el de la versión que no armó o la comprobación que no pudo hacer (`build_failed`, `github_unavailable` o `tests_failed`). Los datasets que dejó fuera, como uno con un hash que no coincide (ADR-0023 §4), y los errores van por su código, en orden, nunca con un mensaje. Los códigos son de listas cerradas, y uno nuevo es otra versión: los de los datasets, `RESEARCH_DATASET_EXCLUSIONS` (`manifest_hash_mismatch`, `object_hash_mismatch`, `object_missing`, `object_too_large` y `record_invalid`); los del actualizador, `RESEARCH_UPDATE_CODES` (`build_failed`, `checks_not_passed`, `github_unavailable`, `not_first_parent_descendant`, `not_merged_by_owner` y `tests_failed`; ADR-0023 §9); y los del motor, `RESEARCH_ENGINE_ERRORS` (`api_rejected`, `api_unavailable`, `checkpoint_failed`, `dataset_excluded`, `internal`, `out_of_memory`, `storage_rejected` y `storage_unavailable`).
- **La nota de cada minuto** (`ResearchEngineNote`, la versión 2.0.0 de `ResearchEngineStatus`; [ADR-0027](adr/0027-panel-del-motor.md) §2) la escribe el motor en `estado/notas/<hora UTC>/` desde el PR 1b de esa ADR, con un proceso aparte que la valida con su contrato y sus reglas antes de escribirla (`research/python/buoh_research/note.py`); el estado de cada hora sigue en la 1.0.0. Es mayor porque sus errores son los de la última hora, no los desde el estado anterior, porque suma campos obligatorios y porque `search.stage`, `search.role` y `search.candidates_evaluated` pasan a `search.phases` y `search.series`. Además de listas cerradas, números, fechas UTC y hashes, lleva el nombre de cada entrada de la agenda, con el patrón de `agenda.py` (minúsculas, cifras y guiones, 64 caracteres como mucho). No cuenta nada posterior a su hora, salvo `main.next_by_utc`, la hora hasta la que puede tardar el siguiente aviso del proceso principal: posterior a `main.last_at_utc` y, como mucho, 48 horas después, el tope de una búsqueda. `phases` son las fases empezadas, en el orden del motor (`RESEARCH_PHASES`): `registration`, `data` y `study`, de la búsqueda y sin serie; `random`, `evolutionary`, `optuna` y `validation` de cada serie, en el orden de `series`; `summary` y `replay`, sin serie; y, desde el PR 3d1 de [ADR-0033](adr/0033-busquedas-en-velas-hasta-shadow.md) §9, `confirmation`, sin serie, la confirmación en ticks de una búsqueda del oro en velas (ADR-0033 §8), que va después del resumen en lugar de la repetición o, en una búsqueda resumida antes del PR 4 de ADR-0033 §9, después de ella. Cada una empieza a la hora de la anterior o después, y no después de la nota; pueden faltar fases, por ejemplo el principio tras un reinicio o una etapa vacía, y la última es la actual. Solo el registro puede ser anterior a `started_at_utc`, la hora desde la que cuenta el tope. Como cada fase va una vez, son 18 como mucho. Desde el PR 4b de ADR-0033 §9, la nota de una confirmación lleva la búsqueda en velas con su hora de inicio, su presupuesto y lo evaluado de cada serie en su resumen, y solo tres fases: el registro, a la hora de inicio de la búsqueda, el resumen, a la de su fin, y `confirmation`; las demás no las escribe, porque el motor no guarda sus horas (ADR-0033 §9, precisión del PR 4b). `confirmation` no cambia la versión de la nota: es un valor más de una lista cerrada, que solo escribe el motor desde el PR 4b de ADR-0033 §9, y un lector anterior rechazaría la nota igual con otra versión; es una excepción a la regla de la versión menor, como la del snapshot de catálogo 2.0.0 con su normalizador 2.1.0 (ver «Versionado y compatibilidad»). La nota no nombra su lista de fases como el snapshot nombra su normalizador: la excepción vale porque la nota vence a los 8 días (ADR-0023 §7), no la referencia ningún dataset, y la web y la API que la leen salen del mismo commit que el contrato. `series` va como en la especificación, `market` y `shuffled` y, si hay, `r_100`, con su presupuesto (ADR-0027 §4). `agenda` va en el orden de la agenda, sin repetir un nombre, con una entrada `running`, que es la búsqueda en curso, y otra `next` como mucho; `done` es una entrada cuya búsqueda ya está resumida, con su `search_id`: una de final fijo ya no corre, y una móvil vuelve a correr cuando los datos componen otra búsqueda. Solo una `waiting` lleva motivo, y siempre (`RESEARCH_AGENDA_REASONS`): su turno (`queued`), datos que todavía no la cubren (`not_enough_data`), una búsqueda suya en curso con otro commit (`other_engine_commit`), un rechazo de la API a su registro (los de `RESEARCH_SEARCH_REJECTIONS`) o un error del motor (los de `RESEARCH_ENGINE_ERRORS`). `hourly` son muestras de las últimas 48 horas, en orden y con una hora entre dos seguidas como mínimo, y su disco no pasa del total. Las ventanas de los errores y de las muestras no incluyen su borde más antiguo: un error de hace 1 hora justa ya no cuenta. Desde el PR que avisa antes de una entrada que no cabe, `candidates_per_hour` de la nota es el ritmo medio de sus 3 últimas horas, o desde la primera serie de la búsqueda en curso si empezó después, y sin una serie empezada, el de la última hora; las de `hourly` siguen siendo las de la hora anterior a cada muestra, y el estado de cada hora sigue con las de la última hora ([ADR-0027](adr/0027-panel-del-motor.md) §4, precisión de ese PR).
- **El diagnóstico** lo deja `buoh-motor-diagnostico` cuando lo arranca el propietario (precisión del PR 5d2 de ADR-0023 §14), y tampoco cuenta nada posterior a su hora. `units` son las de `RESEARCH_VPS_UNITS`, en su orden: `buoh-backtest.path`, `buoh-backtest.service`, `buoh-motor-actualizar.service`, `buoh-motor-actualizar.timer`, `buoh-motor-probar.service` y `buoh-motor.service`. Cada una lleva el `LoadState`, el `ActiveState` y el `Result` de systemd, de las listas `SYSTEMD_LOAD_STATES`, `SYSTEMD_ACTIVE_STATES` y `SYSTEMD_RESULTS`, con `other` para un valor que no está en ellas, y su último cambio de estado; solo un servicio, sus reinicios, su última salida y su memoria, que puede faltar. La versión actual es la última de las instaladas, que no se repiten, o `null` sin ninguna; las en uso van en orden. `last_update` sigue las reglas del estado. Las sondas son las de ADR-0023 §13 desde el VPS: `capture_delete`, borrar con `motor-lectura` una clave que no existe en `buoh-captura`, que tiene que dar `denied`, su 403; y `permanent_rewrite`, escribir con `motor-investigacion` y `If-None-Match: *` sobre un objeto de `permanente/`, que tiene que dar `locked`, el 409 de su regla de bloqueo. Ninguna cambia un objeto que existe: `not_locked` es el 412 de la condición, y `no_object`, un `permanente/` vacío. `accepted` es una alarma: `motor-lectura` puede escribir en `buoh-captura`, o la escritura condicional se aceptó, porque el objeto listado ya no estaba, y dejó un objeto vacío. `failed` es cualquier otra respuesta, o ninguna. Nunca lleva un mensaje, una variable del entorno, una línea de comandos, una dirección ni una credencial.
- **El informe semanal** va de un lunes a las 00:00 UTC al siguiente. `candidates_evaluated` suma las de sus búsquedas, y cada una lleva sus controles; una en curso, sin resumen. `controls` son los últimos 20 controles de la versión, o los que haya, y fallan con 4 o más aprobados (ADR-0025 §4). Cada búsqueda lleva la versión del motor que la corrió, una de `engine_versions`. El informe dice también qué versiones tienen las congelaciones detenidas por una diferencia de paridad con `apps/backtest` (`parity_mismatch_versions`, ADR-0024 §9: desde su PR 5d, las que el registro del motor sabe antes del fin de la semana con alguna repetición `mismatch`, sin que venzan) y qué búsquedas marcó la API como inconsistentes (ADR-0025 §3). No hay propuestas de una búsqueda inconsistente, de una versión con una diferencia de paridad ni, con los controles fallando, de la versión de `controls`; las que hay son de búsquedas de la semana sobre ticks de R_100 o del oro, y lo demás que encontró va en `not_live_findings`. La `1.1.0` (ADR-0023 §14, precisión del PR del informe semanal) da las diferencias de paridad con la hora en que se supo cada una (`parity_mismatches`) y la hora en que se detuvo la versión de `controls` por sus controles (`stopped_since_utc`, nunca `null` con `failing`), y esas reglas miran las horas: no hay propuestas de una versión congeladas desde su diferencia de paridad ni, en la de `controls`, desde que se detuvo, y cada propuesta se congeló en la semana. Las propuestas son las congelaciones que registró la API, con si son de demostración; una de demostración es la única propuesta de su búsqueda. Una búsqueda terminada lleva los filtros de su serie del mercado (`market_filters`), en el orden de `RESEARCH_FILTERS`, con `measured` hasta sus `finalists` y cada `passed` hasta `measured`, o `null`; cada propuesta y cada hallazgo es de una búsqueda con ellos, y las de una búsqueda que no son de demostración no pasan del menor `passed`, porque pasan todos. Los patrones del estudio son descriptivos, de la ventana de entrenamiento, y no son evidencia (ADR-0023 §1). Salen de los cierres de cada minuto UTC, y el retorno de un minuto es su cierre entre el del minuto anterior, menos 1: `autocorrelation`, la correlación de los retornos con los de `bucket` minutos antes, de 1 a 5; `hour_of_day` y `day_of_week`, la desviación típica de los retornos de cada hora UTC o de cada día UTC, con el domingo en 0, en puntos básicos; `volatility_regime`, de cada tercil de la volatilidad de cada hora (`bucket`, de 0 a 2), la fracción de sus horas cuya hora siguiente sigue en él; y `cross_market`, sin `bucket`, la correlación de los retornos de cada hora con los de `other_symbol`, en las horas que comparten sus ventanas. `sample` es su número de pares o de retornos (precisión del PR 4d3b de ADR-0023 §14).
- **Validación runtime:** el JSON Schema describe la forma, y las reglas de los puntos anteriores, que relacionan campos, solo las comprueba el runtime, y solo cuando la forma es correcta, para que un documento mal formado dé sus errores y nunca una excepción. Las pruebas de `packages/contracts/test/research.test.ts` fijan las identidades con valores calculados fuera del paquete.

## El encargo de la vista

Lo que deja el motor de investigación en el VPS para que `buoh-backtest` escriba la vista de unos datasets de la captura ([ADR-0024](adr/0024-semantica-del-backtest.md) §9, «Encargos» y «Las series del motor»), y lo que deja `buoh-backtest` al terminar, en `packages/contracts/src/research-view.ts` desde el PR 5a de [ADR-0023](adr/0023-motor-de-investigacion.md) §14, en su versión `1.0.0`. Pasan entre dos unidades con usuarios distintos, así que cada lado valida lo que lee.

```text
ResearchViewJob: { schema_version: "1.0.0", version: commit de 40 cifras hexadecimales,
  resume: { saved_sha256: Sha256Hex, dataset: ResearchDatasetManifest } | null,
  datasets: ResearchDatasetManifest[],                  # 0..200, seguidos, de un log
  next_log_first: ResearchDatasetManifest | null }      # para escribir el final del log
ResearchViewJobResult: { schema_version, job_sha256: Sha256Hex, status: "completed" | "failed",
  error_code: ViewJobError | null,
  datasets: { dataset_id, parts: ViewPart[], saved_sha256, saved_bytes: 1..16 MiB }[],
  end_parts: ViewPart[] | null }
ViewPart: { part_index, row_count: 1..50000, object_sha256, object_bytes: ..16 MiB,
            logical_sha256, logical_bytes: ..64 MiB }   # hasta 1000 por dataset o por final
```

- **El encargo.** `ResearchDatasetManifest` es el de «Mensajes de la API». Sus datasets son de un log de una secuencia de la captura y siguen al de `resume`, o empiezan en el segmento 0; pide al menos uno, o solo el final de un log con `resume`. El log siguiente es de la misma secuencia, con un número mayor, y empieza en su segmento 0. `version` es la versión del motor de su búsqueda, el commit de `main` de esa versión instalada, que puede no ser la más nueva si la búsqueda sigue de un punto de control (ADR-0023 §9; ADR-0024 §9, «Versión»), y `buoh-backtest` rechaza la de otra (`version_unsupported`). Se nombra por el SHA-256 de su JCS, que es el `job_sha256` de su resultado, y no pasa de 1 MiB, como su resultado.
- **Los archivos.** En la carpeta que comparten las dos unidades: el motor deja el encargo en `encargos/<SHA-256>.json`, después de escribirlo en `preparando/`; `buoh-backtest` lo mueve a `en-curso/` y deja en `resultados/` las partes (`<object_sha256>.ndjson.gz`), el JCS del estado con el que sigue el log después de cada dataset (`<saved_sha256>.estado.json`, el `SavedLogView` de `apps/backtest`, de 16 MiB como mucho) y, al final, el resultado (`<job_sha256>.json`). El motor guarda las partes en su caché, comprobadas enteras, y cada estado en `vista-1/estados/<saved_sha256>.json`, de donde lo lee el encargo siguiente.
- **El resultado.** Uno `completed` no tiene código y da cada dataset del encargo en su orden, con sus partes como las de la vista para el motor («DataViewEvent»), y `end_parts` solo si el encargo pedía el final del log. Uno `failed` tiene su código y no da partes. Las partes van en orden desde 0.
- **Errores** (`RESEARCH_VIEW_JOB_ERRORS`): los de la vista y su lectura por partes (`log_not_derivable`, `part_integrity_failed`, `part_too_large`, `series_not_contiguous` y `version_unsupported`); `job_invalid`, un encargo que no cumple su contrato, que no es su JCS o que pide un estado que no está en la caché o no es el de su dataset; `internal`, otro fallo de `apps/backtest`; y los de una unidad que termina sin dejar el resultado (`out_of_memory`, `timeout` e `interrupted`, ADR-0024 §9).
- **Validación runtime:** el JSON Schema describe la forma, y las reglas entre campos de los puntos anteriores solo las comprueba el runtime: `researchViewJobSchema` y `researchViewJobResultSchema` en TypeScript y, las del resultado, `buoh_research.view_jobs` en Python. Las pruebas de `packages/contracts/test/research-view.test.ts` fijan el SHA-256 del encargo con un valor calculado fuera del paquete.

## El encargo de la repetición

Lo que deja el motor de investigación en el VPS para que `buoh-backtest` repita con `packages/strategy-sdk` los backtests de sus finalistas ([ADR-0024](adr/0024-semantica-del-backtest.md) §9, «Encargos» y «Fallos»), y lo que deja `buoh-backtest` al terminar, en `packages/contracts/src/research-backtest-job.ts` desde el PR 5b de ADR-0024 §12, en su versión `1.0.0`, y desde el PR 6a de [ADR-0025](adr/0025-protocolo-estadistico.md) §15 también en la `1.1.0`, con los filtros de su §4. Va por las mismas carpetas que «El encargo de la vista», con las mismas reglas, y cada lado valida lo que lee.

```text
ResearchBacktestJob: { schema_version: "1.0.0", version: commit de 40 cifras hexadecimales,
  datasets: ResearchDatasetManifest[],                  # 1..10 000: la serie
  backtests: { spec: BacktestSpec sin series, definition: StrategyDefinition }[] }   # 1..50
ResearchBacktestJobResult: { schema_version, job_sha256: Sha256Hex, status: "completed" | "failed",
  error_code: BacktestJobError | null,
  backtests: { backtest_id: "sha256:<Sha256Hex>", result_sha256: Sha256Hex, result_bytes: 1..1 MiB }[] }
# 1.1.0: lo mismo, con schema_version: "1.1.0" y
ResearchBacktestJob.filters: { family: { n: N_val ≥ 1, statistics: { count, sum_micros, sum_squares_micros } },
  candidates: { validation, cost_scale_1.5, latency_2000: número de backtest, neighbors: número[] }[] } | null
ResearchBacktestJobResult.filters: { backtest_id, failed: RESEARCH_FILTERS[],
  sample: { schedule_days, trades } | null,
  daily_sharpe: { days, sharpe: SignedFixed6 | null, skewness: SignedFixed6 | null, kurtosis: Fixed6 | null } | null,
  deflated_sharpe: { n, variance: Fixed6 | null, expected_max: Fixed6 | null, value: Fixed6 | null },
  variants: { cost_scale_1.5: Cents | null, latency_2000: Cents | null },
  subwindows: { from_utc, to_utc, net_result_cents }[3] | null,
  neighbors: { strategy_version_id, validation_net_result_cents: Cents | null }[] }[] | null   # 0..24 vecinas
```

- **El encargo.** Son de 1 a 50 backtests de la misma serie, en uno o varios recorridos de `runBacktests` a la vez (ADR-0024 §1, y §9, precisión del PR que reparte el encargo en hilos): cada finalista va entera en el mismo, con sus variantes y sus vecinas, y cada backtest da el mismo resultado en cualquiera. La serie va una sola vez, con el manifiesto de cada dataset, por secuencia en orden de su nombre y cada una seguida, sin repetir ningún dataset: 50 copias de una serie de 10 000 datasets no cabrían. Los datasets de cada secuencia van en el orden de la serie, y si siguen su log lo comprueba `apps/backtest` (`series_not_contiguous` en cada `BacktestResult`, §4 de ADR-0024). El `BacktestSpec` de cada backtest es el suyo con esa serie (`researchBacktestJobSpecs`), y su estrategia es la versión que nombra. Un `BacktestSpec` o una `StrategyDefinition` con otras versiones que las que conoce el contrato hacen que el encargo no valga, y no dan `version_unsupported` a ese backtest, como en un recorrido de `runBacktests` (precisión del PR 4c de ADR-0024 §12), porque el encargo es de la misma versión de buoh que lo corre. `version` es la del motor de su búsqueda, como en el de la vista, y es la última clave de su JCS, que lee `infra/vps-investigacion/backtest.sh`. Se nombra por el SHA-256 de su JCS y no pasa de 16 MiB: el manifiesto de un dataset, con la clave de producción, ocupa unos 600 bytes. Su resultado, de 1 MiB.
- **Cuál es cuál.** En `encargos/`, un archivo que empieza por `{"backtests":`, la primera clave del JCS de este encargo, es de la repetición, y los demás, de la vista, también uno que no se puede abrir. Se mira solo ese principio, así que también uno que pasa de 16 MiB, que no es un archivo normal o que no es JSON recibe el resultado de su clase, como el que deja `terminar` a uno que se quedó en curso. La versión se mira antes que el contrato: uno de otra versión del motor es `version_unsupported` aunque no cumpla este contrato, porque el de esa versión puede ser otro.
- **Los archivos.** `buoh-backtest` lee los objetos de la serie de la caché del motor (`objetos/`, como en la vista) y deja en `resultados/` las partes de cada backtest (`<object_sha256>.ndjson.gz`), el manifiesto de cada uno (`<result_sha256>.resultado.json`, el JCS de su `BacktestResult`) y, al final, el resultado del encargo (`<job_sha256>.json`). Una parte que cerró un backtest que falla después no la cita ningún manifiesto («Backtest»).
- **El resultado.** Uno `completed` da cada backtest del encargo, en su orden, con su identidad (`deriveBacktestId`) y el SHA-256 y el tamaño de su `BacktestResult`, `completed` o `failed` con su código: un fallo de los datos o de un backtest, como `part_integrity_failed` o `window_outside_series`, queda ahí y no hace fallar el encargo. Uno `failed` tiene su código y no da ningún backtest.
- **Los filtros** (versión `1.1.0`; ADR-0025 §4, precisión del PR 6a de su §15 en ADR-0024 §12). El encargo dice, de cada finalista, por su número en `backtests`, su validación, con `cost_scale` de 1; su variante de costos, la validación con `cost_scale` de 1,5; su variante de latencia, la validación con 2000 ms, o la validación misma si ya los tiene; y sus vecinas, en su orden, cada una la validación con otra estrategia, que corren en el mismo recorrido. Lleva también la familia de la serie del mercado: `N_val` y los estadísticos de sus mediciones en validación, como los da `ResearchFamilyStats` («Evaluación»), con `N_val` de al menos sus mediciones. El resultado da cada finalista en el orden del encargo, con lo que calcula `@buoh/backtest/estadistica`: la muestra (los días UTC con horario de la validación y sus operaciones), el Sharpe diario y sus momentos, el Sharpe deflactado con `N_val` y `V_val`, el resultado neto de las dos variantes, los tres tramos y el de cada vecina; `null` donde el backtest falló, o donde no está definido: `V_val` con menos de 2 mediciones, y entonces, con `N_val` de más de 1, también `SR₀` y el deflactado, mientras que con `N_val` de 1 `SR₀` es 0; el Sharpe con menos de 2 días o todos iguales; y los tramos con menos de 3 días. `failed` son los de `RESEARCH_FILTERS` que no pasa, en su orden: `costs_and_latency`, sin las dos variantes positivas; `deflated_sharpe`, por debajo de `0.950000`; `min_sample`, con menos de 30 días con horario o de 30 operaciones; `neighbors`, sin ninguna vecina o con menos de 2 de cada 3 positivas, y una fallida no es positiva; y `subwindows`, con menos de 2 tramos positivos (`researchFailedFilters`). Es `null` si el encargo no los pidió o falló. Un encargo `1.0.0` no lleva filtros, y su resultado es el de antes; el resultado de un encargo que falla entero va en la versión que dice el encargo, o en la `1.0.0` si no se puede leer.
- **Errores** (`RESEARCH_BACKTEST_JOB_ERRORS`), los de un encargo que falla entero: `job_invalid`, uno que no cumple su contrato, que no es su JCS, cuyo SHA-256 no es su nombre o que pasa de 16 MiB; `version_unsupported`, uno de otra versión del motor; `internal`, otro fallo de `apps/backtest`, como no poder escribir en `resultados/`; y los de una unidad que termina sin dejar el resultado (`out_of_memory`, `timeout` e `interrupted`, ADR-0024 §9).
- **Lo que hace el motor** (precisión del PR 5d de ADR-0024 §12, en `research/python/buoh_research/replay.py`). Repite los backtests de cada finalista después de registrar el resumen de su búsqueda: el entrenamiento, la validación y sus variantes, con la serie de las secuencias del mercado, en encargos de como mucho 50 y uno a la vez. Desde el PR de la repetición de ADR-0023 §14, en dos pasos: primero la base, el entrenamiento y la validación de cada finalista, en encargos `1.0.0`; después, las variantes, y con los filtros también las vecinas, solo de las que pasan la muestra mínima con un resultado neto positivo en su validación repetida, y las variantes de las que las repiten para ser la de demostración, sin sus vecinas si no la pasan. Cada encargo lleva como mucho 3 finalistas, una por hilo de `buoh-backtest`, y uno de varias que termina sin un resultado que se pueda usar, salvo con `version_unsupported`, se repite una vez con cada una de las que valen la pena sola (ADR-0023 §14, precisión de ese PR). Un `interrupted` se repite una vez. Con `out_of_memory`, `timeout` o un segundo `interrupted` escribe él mismo el `BacktestResult` `failed` de cada backtest («Backtest»); con `job_invalid`, `internal` o `version_unsupported` no escribe ni registra nada, y esos backtests quedan sin repetición. Sube a `permanente/` las partes, el resultado y el `BacktestSpec` y registra cada uno con su paridad («Mensajes de la API»). Desde el PR 5a de ADR-0027 §9, antes del primer registro de cada finalista sube también su definición, en JCS, a `permanente/estrategias/`, con el SHA-256 de su contenido por nombre, el de su `strategy_version_id`: una vez cada vez que sigue la repetición de sus finalistas (ADR-0027 §6 y §7, «Las 5 finalistas»). Una repetición que se corta y sigue la vuelve a subir, y R2 no la cambia, porque ya existe (`If-None-Match`; ADR-0023 §7). Con `job_invalid`, `internal` o `version_unsupported` tampoco la sube, porque no registra nada (ADR-0024 §12, precisión del PR 5b). Lo que repite y lo que ya hizo lo guarda con el punto de control de la búsqueda, y borra los archivos de cada encargo al terminarlo. Si los datos de la búsqueda ya no se pueden comprobar, la da por hecha con su resumen, y lo que falta queda sin repetición. Desde el PR 6b de ADR-0025 §15, en una búsqueda sobre ticks de R_100 o del oro, espera a la familia de la API y pide la `1.1.0`: cada finalista entera, con sus backtests y sus vecinas, en el mismo encargo, y tantas finalistas como quepan en sus 50 backtests; de las vecinas no sube ni registra nada, y guarda los filtros de cada finalista con lo que repite. Desde el PR de la repetición, la `1.1.0` lleva de cada finalista su validación, que ya registró la base, sus variantes y sus vecinas. Sin la familia, la pide sin filtros, como la `1.0.0` (ADR-0023 §14, precisión del PR 6b de ADR-0025).
- **Validación runtime:** el JSON Schema describe la forma, con las dos versiones, y las reglas entre campos de los puntos anteriores solo las comprueba el runtime, `researchBacktestJobSchema` y `researchBacktestJobResultSchema`, también que `failed` sea el de sus cifras. Las pruebas de `packages/contracts/test/research-backtest-job.test.ts` fijan el SHA-256 del encargo y la identidad de cada backtest con valores calculados fuera del paquete.

## Evaluación

Los contratos de la evaluación de F2.8 ([ADR-0025](adr/0025-protocolo-estadistico.md) §3, §5, §7 y §11), en `packages/contracts/src/evaluation.ts` desde el PR 3 de su §15, los cuatro en su versión `1.0.0` (la respuesta de la congelación, como mensaje de la API, no lleva `schema_version`), con su JSON Schema generado (`research-family-stats`, `research-candidate-freeze`, `research-candidate-freeze-registration`, `strategy-pre-registration` y `evidence-report`), que lee `research/python`. La familia la compone la API y la congelación la escribe el VPS; el registro previo y el informe los compone la API. Las rutas que los usan llegan con los PR 4a, 4b y 7 de ADR-0025 («Mensajes de la API»). El informe lo compone la cola de la API desde el PR 5b, al terminar la prueba fuera de muestra de cada versión revisada, y lo guarda con ella (ADR-0019 §7, precisión de ese PR).

```text
ResearchFamilyStats: { schema_version: "1.0.0", search_id, data: "ticks" | "deriv_candles",
  series: { role, symbol,                                  # las de la búsqueda, en su orden
            searches: { search_id, state: FamilyState, validation_finalists: 1..1000,
                        statistics: { train: Stats, validation: Stats } | null }[],   # por search_id, 1..1000
            validation: { n, statistics: Stats },          # N_val y sus sumas
            train: { n, statistics: Stats } }[],           # N_train y sus sumas
  pending: boolean, blocked: boolean }
FamilyState: "running" | "pending" | "consistent" | "asserted" | "inconsistent" | "failed"
ResearchCandidateFreeze: { schema_version, search_id, confirmation_id?,      # solo en una confirmada (ADR-0033 §6)
  candidate_number,
  definition: StrategyDefinition, strategy_version_id, rules_id,
  backtests: { train, validation, cost_scale_1.5, cost_scale_2, latency_0, latency_2000 },  # BacktestId
  neighbors: { strategy_version_id, validation_net_result_cents }[],                       # 0..24
  pbo: Fixed6 | null, controls: { role: "shuffled" | "r_100", result }[],                   # 1..2
  recent_controls: { considered: 0..20, approved: 0..20 },
  mechanism: Pattern | "not_identified", demonstration: boolean,
  candle_validation?: { metric_micros, trade_count } }      # solo en una confirmada (ADR-0033 §6)
ResearchCandidateFreezeRegistration: { search_id, candidate_number, freeze_id, version_id, evaluation_id,
  pre_registration_id, frozen_at_utc, out_of_sample: { from_utc, to_utc, days: 14..56 }, demonstration }
StrategyPreRegistration: { schema_version, evaluation_id: UuidV7, registered_at_utc,
  strategy: { strategy_id, semantic_version, version_id, rules_id, responsible },
  origin: { search_id, candidate_number, freeze_id },
  hypothesis: "positive_out_of_sample_result_per_trade", mechanism,
  universe: { source: "deriv_options", symbol: "R_100" | "frxXAUUSD", data: "ticks" },
  dataset_set_id,
  windows: { train, validation, out_of_sample: { from_utc, to_utc, days }, out_of_sample_indicators_from_utc },
  validation_trades, execution: { latency_ms, cost_scale: "1" }, backtest_versions,   # los de BacktestSpec
  metrics: { primary: "daily_sharpe", auxiliary: "backtest_metrics" }, baseline: "no_trading_and_no_edge",
  family: { validation: { n, statistics }, train: { n, statistics }, source: "recomputed" | "asserted" },
  confirmation?: { confirmation_id,                                    # solo en una confirmada (ADR-0033 §5)
                   candles: { validation, train }, ticks: { validation, train } },   # { n, statistics }
  promotion: { min_trades: 30, wealth_threshold: "200", net_result: "positive",
               max_drawdown_percent: Amount } | null,
  pause: "drift_or_max_drawdown", retirement: "owner_decision", demonstration: boolean }
EvidenceReport: { schema_version, evaluation_id, version_id, composed_at_utc,
  outcome: "passed" | "failed" | "not_validated" | "demonstration", code: NotValidatedCode | null,
  train: Window, validation: Window, out_of_sample: Window | null,
  deflated_sharpe: { train: Deflated, validation: Deflated },
  betting: { trades, wealth: Fixed6, threshold: "200",
             invalid: "loss_beyond_stake" | "overlapping_trades" | null } | null,
  context: { probabilistic_sharpe: Fixed6 | null, validation_comparison: Fixed6 } | null,
  baseline: { no_edge_cents, tie_fraction: Fixed6 | null } | null,
  variants: { variant, backtest_id, net_result_cents }[4], subwindows: { from_utc, to_utc, net_result_cents }[3],
  vps_asserted: { neighbors, pbo, controls, recent_controls, mechanism },
  frozen_versions: { version_id, frozen_at_utc, same_family, outcome | null, code | null }[],
  pre_registration: StrategyPreRegistration,
  confirmation?: { confirmation_id, search_id,                         # solo en una confirmada (ADR-0033 §6)
                   candle_validation: { metric_micros, trade_count } },
  assumptions: { assumption, decisions }[], limitations: Limitation[] }
Window: { backtest_id, result_logical_sha256, metrics: BacktestMetrics,
          daily_sharpe: { days, sharpe: SignedFixed6 | null, skewness: SignedFixed6 | null, kurtosis: Fixed6 | null } }
Deflated: { n, variance: Fixed6, expected_max: Fixed6, value: Fixed6 | null }
```

- **La familia.** Por cada serie de la búsqueda consultada, la del mercado y sus controles en su orden, con R_100 solo en una del oro, las búsquedas de su familia (ADR-0025 §3) por `search_id`, con la consultada. Desde el PR 3b2 de ADR-0033 §9, la serie del mercado de una búsqueda del oro en ticks lleva también las confirmaciones con la validación solapada, por su identidad en `search_id` («Las repeticiones y la familia»), con la misma forma. Solo una `consistent`, recalculada desde sus listas e igual a su resumen, o `asserted`, con los del resumen porque sus listas vencieron antes del recálculo, lleva sus estadísticos (`Stats`, los de «Investigación»). `validation.n` es `N_val`: de cada búsqueda, el mayor de sus `validation_finalists` y de lo medido, y de una sin estadísticos, lo registrado; `validation.statistics` y `train.statistics` suman los de las que los tienen, y `train.n`, sus mediciones en entrenamiento. `V_val` y `V_train` salen de esas sumas con la biblioteca de ADR-0025 §8, sin redondeo intermedio. `pending` es que alguna está `pending`, con su resumen y sus estadísticos en la cola (`family_pending`), y `blocked`, que alguna es `inconsistent` o `failed`, y entonces la familia no congela nada.
- **La congelación.** La definición es la de su candidata (`origin`), en `disabled` y sin `promoted_from`, sobre `ticks` de R_100 o del oro, los mercados en vivo (ADR-0023 §6), con su huella (`deriveStrategyVersionId`) y la de sus reglas (`deriveStrategyRulesId`): `sha256:` y el SHA-256 del JCS de la definición sin `strategy_id`, `semantic_version`, `responsible`, `origin` ni `description`. Cita sus seis repeticiones por su `BacktestId`, todas distintas salvo la variante de la latencia de la búsqueda, que es la de validación (precisión del PR 5a de ADR-0024 §12). Su versión semántica es la 1.0.0 (ADR-0023 §6). Las vecinas, la PBO, los controles y el mecanismo los afirma el VPS y solo pueden impedirla: los controles llevan la barajada y, solo en una del oro, R_100; con 4 o más aprobados de los últimos 20, o con la PBO por encima de 0,5, no hay congelación, tampoco de demostración; y, salvo en una de demostración, tiene alguna vecina, con al menos 2 de cada 3 con resultado neto positivo. Su identidad es `deriveResearchFreezeId`, el SHA-256 de su JCS.
- **El registro previo** lo compone la API al congelar, append-only, con su identidad (`deriveStrategyPreRegistrationId`). `evaluation_id` es la evaluación que cita la versión de `shadow` en `promoted_from` (ADR-0022 §10). Las reglas y los rangos son los de la versión y la especificación de su búsqueda, por su huella, y la serie, la del conjunto de datasets de la búsqueda. Las ventanas van en orden y sin solaparse: el entrenamiento, la validación y la fuera de muestra, que empieza a la hora de la congelación (`registered_at_utc`) y dura `D` días naturales, `outOfSampleDays`: las 60 operaciones al ritmo de la validación (`validation_trades` entre sus días naturales), hacia arriba, entre 14 y 56, y 56 sin operaciones. Sus indicadores arrancan al menos 7 días antes. Los estadísticos de la familia de la serie del mercado se fijan aquí, `asserted` si alguno es del resumen. Solo una de demostración va sin criterio de promoción.
- **Los códigos de «no validada»** (`NOT_VALIDATED_CODES`) son la causa de una revisión técnica fallida (`REVIEW_FAILURE_CODES`: los de ADR-0024 §7, `data_unavailable` y lo que no se cumple, `definition_mismatch`, `filters_mismatch`, `hash_mismatch`, `parity_not_matched` y `pre_registration_incomplete`), los mismos errores en la prueba fuera de muestra, y, con su resultado, `betting_invalid`, `insufficient_sample` y `baseline_unavailable`. Sin resultado quedan los de `REVIEW_FAILURE_CODES` (`NO_RESULT_CODES`). Solo los de ADR-0024 §7 y `data_unavailable` vuelven a admitir las mismas reglas en otra congelación (`REFREEZE_CODES`; ADR-0025 §5).
- **El informe.** `outcome` es el de `oos_test_completed`. Sin resultado fuera de muestra (`out_of_sample`, `betting`, `context` y `baseline` en `null`) solo con un código sin resultado. Con resultado, salvo en una de demostración, el código es `betting_invalid` con una prueba inválida, `insufficient_sample` con menos de 30 operaciones, `baseline_unavailable` sin línea base (ADR-0025 §11), y si no hay código, `passed` con la riqueza en 200 o más, el resultado neto positivo y la caída máxima por debajo del tope de su criterio, y `failed` si no. Una de demostración no tiene criterio de ventaja ni pide las 30 operaciones: termina `demonstration`, o `not_validated` con un código sin resultado o sin línea base (`baseline_unavailable`). La prueba usa cada operación fuera de muestra, y el informe con resultado sale al cerrar su ventana. El Sharpe deflactado usa la `n` de la familia fijada en el registro previo. Las variantes van en el orden de `RESEARCH_BACKTEST_VARIANTS`, y las subventanas parten la validación en tres tramos seguidos, los dos primeros con los mismos días naturales y el último con los que sobran (ADR-0025 §4). Las limitaciones son las de su condición, en orden: `baseline_approximate` con la línea base, desde el PR 3c2 de ADR-0033 §9 `confirmed_in_ticks` en una confirmada en ticks, `demonstration_no_edge` en una de demostración, `no_neighbors` sin vecinas, desde el mismo PR `shuffled_control_only` en una confirmada, `statistics_asserted` con la familia afirmada y siempre `vps_asserted` («La congelación», en «Las búsquedas en velas confirmadas en ticks»). `frozen_versions` son todas las del símbolo, hasta 2000, de la más vieja a la más nueva, cada una una vez y esta con su resultado; `same_family` dice si es de su familia. Las cifras van con 6 decimales y redondeo al par (ADR-0025 §8); la riqueza, sin tope. Su identidad es `deriveEvidenceReportId`, el SHA-256 de su JCS, de 1 MiB como mucho (ADR-0025 §10).
- **Validación runtime:** como en «Investigación», el JSON Schema describe la forma, y las reglas entre campos solo las comprueba el runtime, con la forma correcta. Las pruebas de `packages/contracts/test/evaluation.test.ts` fijan las huellas de las reglas con valores calculados fuera del paquete.
- **Vectores.** [`test-vectors/evaluation-freeze/v1`](../../test-vectors/evaluation-freeze/v1/) tiene congelaciones con lo que la API lee al registrarlas y, de cada una, su primer motivo de rechazo o su registro previo con su identidad, calculados fuera de `apps/api` y de `packages/contracts`, desde ADR-0025 §5 y §7 (PR 4b de su §15). Cubren cada motivo de `RESEARCH_FREEZE_REJECTIONS` y las ventanas fuera de muestra de 14, de `D` y de 56 días. [`test-vectors/evaluation-filters/v1`](../../test-vectors/evaluation-filters/v1/) tiene los filtros de ADR-0025 §4 de una finalista, cada uno en su borde, con lo que da `ResearchBacktestJobResult.filters` sin sus identidades, y un caso de varios días que recorre el backtest entero; la regla de los 4 de los últimos 20 controles; y los bits de las funciones de `@buoh/backtest/estadistica`, para el motor, que calcula los filtros de los controles en Python (PR 6b de ADR-0025 §15). [`test-vectors/evaluation-oos/v1`](../../test-vectors/evaluation-oos/v1/) tiene, de una versión revisada, lo registrado (su congelación y su registro previo, de los vectores de la congelación, y su réplica) y cómo terminó su prueba fuera de muestra, con sus operaciones o con su código, y espera lo que calcula el hijo de la API (la prueba por apuestas, el contexto y la línea base), cómo termina su evaluación y el informe entero, con su identidad, calculados fuera de `apps/api` y de `packages/contracts` (PR 5b de ADR-0025 §15). Cubren una estrategia que gana en entrenamiento y pierde fuera de muestra, la riqueza en 200 y justo debajo, menos de 30 operaciones, dos operaciones solapadas, la caída máxima en su tope, una sin datos, una de demostración, un sube/baja con empates y una validación sin operaciones.

## Las búsquedas en velas confirmadas en ticks

Lo que fija [ADR-0033](adr/0033-busquedas-en-velas-hasta-shadow.md) para llevar a `shadow` una búsqueda del oro en velas de Deriv. Desde el PR 1b de su §9, en `research/python`: la versión en ticks de una finalista y la medición de §7. Desde el PR 3a, en `packages/contracts/src/research-confirmation.ts`: la misma conversión en TypeScript y los dos documentos que escribe el motor al confirmar. Desde el PR 3b1, sus dos rutas, sus mensajes y su auditoría («Las rutas»); desde el 3b2, los backtests de la confirmación y la familia unida («Las repeticiones y la familia»); desde el 3c1, la congelación, y desde el 3c2, la prueba fuera de muestra y el informe («La congelación»); la fase de la nota llega con el 3d (ADR-0033 §9, precisiones de los PR 3a, 3b1, 3b2, 3c1 y 3c2).

### La versión en ticks de una finalista

`tick_version` en `research/python/buoh_research/tick_version.py` (ADR-0033 §2): la misma `StrategyDefinition`, que cumple su JSON Schema y sus reglas entre campos, del oro (`frxXAUUSD`) sobre `deriv_candles`, con dos cambios en `market`: `data` pasa a `ticks`, y `quality_profile_id` y `quality_profile_sha256` pasan a ser los de la secuencia en vivo del oro que declaran las búsquedas del oro en ticks de la agenda, `deriv_options-publication-v1-frxXAUUSD`. Todo lo demás queda igual, también `origin`, así que su huella (`deriveStrategyVersionId`) cambia y su origen sigue siendo la búsqueda en velas con el número de la finalista. Cualquier otra definición no tiene versión en ticks. La serie de ticks que le corresponde tiene las mismas secuencias de los lotes que la serie en velas, con `frxXAUUSD` y `lotes_historia_frxxauusd` en lugar de `lotes_velas` y `lotes_historia_velas`, en orden. Los vectores de [`test-vectors/research-tick-version/v1`](../../test-vectors/research-tick-version/v1/) fijan la salida y su huella de cada temporalidad (`1m`, `5m` y `15m`) y tipo de contrato, y lo que se rechaza; los comprueban `research/python/tests/test_tick_version.py` y, desde el PR 3a, `packages/contracts/test/research-confirmation.test.ts`, con la conversión en TypeScript: `deriveTickVersion`, que rechaza lo mismo con `TickVersionError`, y `tickSequences`, como `tick_sequences`. Su inversa, `deriveCandleVersion`, devuelve a una versión en ticks del oro, con el perfil de la secuencia en vivo, `deriv_candles` y el perfil de la búsqueda en velas: con los vectores, da la definición de la que salió, y es como la API comprobará que una versión en ticks es la de una finalista (ADR-0033 §6).

### La confirmación

`ResearchConfirmationSpec` y `ResearchConfirmationSummary`, los dos en su versión `1.0.0`, con su JSON Schema generado (`research-confirmation-spec` y `research-confirmation-summary`), que lee `research/python` desde el PR 4a (ADR-0033 §3 y §4). Los escribe el VPS, así que son dato no confiable, como los de «Investigación».

```text
ResearchConfirmationSpec: { schema_version, search_id,                 # la búsqueda en velas
  candidate_numbers: integer[1..1000],                                 # sus finalistas, en orden
  market: { source: "deriv_options", symbol: "frxXAUUSD", data: "ticks",
            quality_profile_id, quality_profile_sha256 },              # el perfil en vivo del oro
  period, windows: { train, validation },                              # los de la búsqueda
  series: { symbol: "frxXAUUSD", sequences },                          # tickSequences, en orden
  validation_finalists: 1..1000,
  lists: { location: "permanente", manifests: { role: "market" | "shuffled", manifest_sha256 }[2] },
  execution: { latency_ms, cost_scale: "1", before_first_quote },      # los de la búsqueda
  versions: { engine, evaluator }, engine_commit }
ResearchConfirmationSummary: { schema_version, confirmation_id, outcome: "completed" | "interrupted",
  started_at_utc, finished_at_utc,                                     # 12 horas como mucho
  finalists: { candidate_number, strategy_version_id,                  # la de su versión en ticks
               train: { metric_micros, trade_count, decisions_fingerprint } | null,
               validation: { metric_micros, trade_count } | null }[1..1000],
  statistics: { train: Stats, validation: Stats }, environment }       # los de «Investigación»
```

- **La especificación.** Las finalistas son todas las de la serie del mercado del resumen de la búsqueda, por su número, y `validation_finalists` es cuántas son. Su perfil es el de la versión en ticks, y su período, sus ventanas y su ejecución, los de la búsqueda: `researchConfirmationMismatches` comprueba, con la especificación de la búsqueda, que es del oro sobre `deriv_candles` y de la versión 1.1.0 del motor o posterior (ADR-0033 §1), que son iguales y que la serie es la de `tickSequences` de su serie del mercado. `lists` es la copia de sus dos listas en `permanente/`, con el SHA-256 de cada manifiesto; la búsqueda en velas no tiene el control de R_100. Su identidad es `deriveResearchConfirmationId`, `sha256:` y el SHA-256 de su JCS. Lo que depende del resumen de la búsqueda, como sus finalistas, sus manifiestos, la PBO y sus controles, lo comprueba la API al registrarla.
- **El resumen.** Lleva una fila por finalista, en el orden de su especificación (`researchConfirmationSummaryMismatches`, con la misma versión del motor), con la huella de su versión en ticks, y con sus mediciones en millonésimas de la métrica principal, o `null` donde no llegó a medir: una medida en validación lo está en entrenamiento, y una completa, `completed`, mide todas en las dos ventanas; `interrupted` es el tope de 12 horas de ADR-0033 §4. La huella de las decisiones es la de entrenamiento de ADR-0023 §6, «Las copias». `researchConfirmationStatistics` da los estadísticos exactos de sus filas, con enteros sin tope: unos que no coinciden con los del resumen no lo rechazan, y la API deja la confirmación inconsistente, como una búsqueda (ADR-0033 §4). Su identidad es `researchDocumentSha256`.
- **Validación runtime:** como en «Investigación», el JSON Schema describe la forma, y las reglas entre campos solo las comprueba el runtime, con la forma correcta.

### Las rutas

Las dos rutas de ADR-0033 §3 y §4, desde el PR 3b1 de su §9, con la credencial del motor y sus límites, como las demás rutas del motor, y sus mensajes de «Mensajes de la API», con su JSON Schema generado (`research-confirmation-registration` y `research-confirmation-summary-registration`). Se guardan append-only en `research_confirmations` y `research_confirmation_summaries` (migración `0014_confirmaciones.sql`).

- **`POST /api/v1/investigacion/confirmaciones`**, con un `ResearchConfirmationSpec` de 64 KiB como mucho. Una búsqueda que la cuenta no tiene es `not_found` (404). Si no la registra, `confirmation_rejected` (422) con el primer motivo, en este orden: `already_confirmed`, la búsqueda tiene otra; `search_not_summarized`, sin su resumen; `confirmation_mismatch`, lo que dice `researchConfirmationMismatches`; `not_confirmable`, la PBO del resumen pasa de 0,5 o un control es `not_computed`, como `_eligible` del motor, así que una búsqueda sin PBO calculada no se detiene por ella; `finalists_mismatch`, los números no son todas las finalistas del resumen, en su orden; y `list_mismatch`, el SHA-256 de un manifiesto no es el de su serie en el resumen. Después, con el tope de 20 búsquedas del día UTC, en el que cuenta (`limit_reached`), y sin el token `api-investigacion`, `not_ready` (503), comprueba la copia de las listas en `permanente/`, como el resumen de una búsqueda comprueba las suyas (`list_missing`, `list_invalid`, `list_mismatch` o `part_missing`), y elige los datasets de su serie de ticks con las reglas de una búsqueda sobre ticks: los que no la dan son `search_rejected` (422), con su motivo. La registra con su conjunto de datasets y su entrada `research_confirmation_registered`, y responde `ResearchConfirmationRegistration`, 201 la primera vez y 200, con lo mismo, si ya tenía esa especificación, sin otra entrada y sin leer R2.
- **`POST /api/v1/investigacion/confirmaciones/{id}/resumen`**, con un `ResearchConfirmationSummary` de 64 KiB como mucho. Una confirmación que la cuenta no tiene es `not_found` (404). Si no lo registra, `confirmation_rejected` (422): `already_summarized`, la confirmación tiene otro; `summary_mismatch`, lo que dice `researchConfirmationSummaryMismatches`; y, sin el token `api-investigacion`, `not_ready` (503). Después lee, de cada fila y en orden, la versión en ticks de `permanente/estrategias/`, por su huella (`definition_missing`, o `definition_invalid` si pasa de 1 MiB, su SHA-256 no es su nombre o no es una `StrategyDefinition` en JCS), y comprueba que su inversa, `deriveCandleVersion` con el perfil de la búsqueda en velas, es la finalista de ese número en el resumen de la búsqueda (`version_mismatch`). Recalcula sus estadísticos (`researchConfirmationStatistics`): unos que no coinciden lo registran `inconsistent`, sin rechazarlo. Lo registra con su entrada `research_confirmation_summarized` y responde `ResearchConfirmationSummaryRegistration`, 201 la primera vez y 200, con lo mismo, si ya tenía ese resumen, sin otra entrada.

### Las repeticiones y la familia

Desde el PR 3b2 de ADR-0033 §9 (§4 y §5), en las rutas de los backtests y de la familia, con su JSON Schema generado (`research-backtest`, `research-backtest-registration` y `research-confirmation-family`).

```text
ResearchConfirmationFamily: { schema_version: "1.0.0", confirmation_id, search_id,   # la búsqueda en velas
  symbol: "frxXAUUSD",
  candles: Part,                  # la serie del mercado de la familia de la búsqueda en velas
  ticks: Part,                    # la familia de ticks del oro de la confirmación, con ella
  union: { validation: { n, statistics: Stats }, train: { n, statistics: Stats } },   # candles + ticks
  pending: boolean, blocked: boolean }
Part: { searches: { search_id, state: FamilyState, validation_finalists, statistics }[],   # por search_id, 1..1000
        validation: { n, statistics: Stats }, train: { n, statistics: Stats } }
```

- **Las repeticiones.** Un `ResearchBacktest` con `confirmation_id` cita la confirmación de su búsqueda en velas (`search_id`). Una que la cuenta no tiene, o que es de otra búsqueda, es `not_found` (404); una sin su resumen, `confirmation_not_summarized`. Se comprueba como la de una finalista, con lo de la confirmación en lugar de lo de la búsqueda: su versión es la de una fila del resumen de la confirmación, que la API comprobó al registrarlo que es la versión en ticks de la finalista de su número (`not_a_finalist`); su serie, del conjunto de datasets de la confirmación (`series_mismatch`); su ventana y sus indicadores, dentro de las ventanas y del período de la confirmación, que son los de su búsqueda (`window_mismatch`); y su ejecución, la de la confirmación o la de una variante (`execution_mismatch`). Cuenta en las 500 repeticiones del día UTC, y, ya registrado con su confirmación, el mismo backtest sin ella es `already_registered`. Su entrada `research_backtest_registered`, 1.2.0, nombra la búsqueda en velas, que tiene como mucho una confirmación. Se guarda en `research_backtests` con su confirmación (migración `0015_repeticiones_de_confirmaciones.sql`), que la base comprueba que es de esa búsqueda y tiene su resumen. La sección Laboratorio no la muestra entre las repeticiones ni las 5 finalistas de la búsqueda en velas; hasta el PR 3d2 de ADR-0033 §9 tampoco en el detalle de una repetición (`not_found`), y desde él la muestra ahí y en la página de su confirmación («Mensajes de la API», «Los backtests»).
- **La familia de ticks del oro.** Una confirmación entra en la serie del mercado de la familia de cada búsqueda del oro en ticks cuya validación se solapa con la suya, por su identidad, con sus `validation_finalists`: `running` sin resumen; `consistent`, con los estadísticos de su resumen, que son los que recalculó la API de sus filas; e `inconsistent`, sin ellos, que bloquea la familia (`blocked`). No tiene `pending`: la API recalcula sus estadísticos al registrar el resumen. No entra en las series de los controles, en la familia de R_100 ni en la de una búsqueda en velas.
- **La familia unida.** `GET /api/v1/investigacion/familias/{id}` con la identidad de una confirmación da `ResearchConfirmationFamily`: la serie del mercado de la familia de su búsqueda en velas (`candles`), su familia de ticks del oro, con ella (`ticks`), y su unión, que suma las dos en `n` y en sus estadísticos. Las dos son de clases de datos distintas, así que ninguna identidad está en las dos y ninguna búsqueda cuenta dos veces. `V_val` es la mayor de las varianzas de `union`, `candles` y `ticks`, que salen de sus sumas con la biblioteca de ADR-0025 §8. La búsqueda en velas consultada tiene su resumen, así que no está `running`, y la confirmación consultada solo está `running`, `consistent` o `inconsistent`. `pending` y `blocked` son los de las dos. La PBO y los controles son los de la búsqueda en velas, que no están aquí.

### La congelación

Desde el PR 3c1 de ADR-0033 §9 (§5 y §6), en `POST /api/v1/investigacion/congelaciones` y en `ResearchCandidateFreeze` y `StrategyPreRegistration`, los dos en su versión `1.0.0`, con un campo opcional cada uno: sin él, una congelación, su registro previo y sus identidades no cambian, y lo que envía el motor instalado tampoco. Desde el 3c2, también la prueba fuera de muestra y el informe, con otro campo opcional en la congelación y uno en `EvidenceReport`, en su versión `1.0.0`.

- **La congelación de una finalista confirmada** cita su confirmación (`confirmation_id`), y su `search_id` y su número son los de la búsqueda en velas, como el origen de su definición, que es la versión en ticks de la finalista. Es del oro, y sus controles son solo el de la serie barajada, porque la búsqueda en velas no tiene el de R_100. Desde el PR 3c2 lleva también, y solo ella, su medición en la validación de la búsqueda en velas (`candle_validation`, como la de `ResearchCandidateRow`), que afirma el VPS y no puede impedirla ni justificarla: el informe la muestra como contexto. Una confirmación que la cuenta no tiene, o de otra búsqueda, es `not_found` (404).
- **Lo que comprueba la API**, en el orden de ADR-0025 §5, con estos cambios: después de `search_not_summarized`, la confirmación tiene su resumen (`confirmation_not_summarized`) y no llegó a su tope de 12 horas (`confirmation_interrupted`); `not_a_finalist` es que la inversa de su definición (`deriveCandleVersion`), con el perfil de la búsqueda en velas, no da la huella de la finalista de su número en el resumen de la búsqueda; la PBO y los controles son los de ese resumen (`summary_mismatch`); cada repetición que cita es de su confirmación (`backtest_invalid`); y `family_blocked` y `family_pending` son los de su familia unida (`ResearchConfirmationFamily`). Ninguno de los motivos nuevos deja una entrada de auditoría.
- **El registro previo** de una finalista confirmada fija la serie del conjunto de datasets de su confirmación (`dataset_set_id`); en `family`, la unión de sus dos familias, `asserted` si alguna búsqueda de las dos usa los estadísticos de su resumen; y en `confirmation`, la confirmación y cada una de las dos familias, la de la serie del mercado de la búsqueda en velas (`candles`) y la de ticks del oro (`ticks`), que `family` suma en `n` y en sus estadísticos. Es del oro.
- **El Sharpe deflactado** de una versión con `confirmation` se calcula, en cada ventana, con `N` de la unión y, de los estadísticos de la unión y de cada familia sola, los de mayor varianza (`deflationFamily` en `apps/api/src/research/freezes.ts`): así `V` es la mayor de las tres. La revisión técnica lo usa en la validación, y el informe, desde el PR 3c2, en las dos ventanas (ADR-0033 §9, precisión del PR 3c1). Sin `confirmation`, son los de `family`.
- **La prueba fuera de muestra y el informe** (PR 3c2). La prueba de una versión confirmada es en ticks, con la serie de su confirmación, y no la de la búsqueda en velas; la confirmación siempre está registrada, porque la congelación la comprobó. Su informe lleva `confirmation`, con su confirmación, su búsqueda en velas y la validación en velas de la congelación, que es contexto y no evidencia; sus limitaciones suman `confirmed_in_ticks` y `shuffled_control_only`; y su Sharpe deflactado, en las dos ventanas, usa `deflationFamily`.
- **Vectores.** `confirmed.json` de [`test-vectors/evaluation-freeze/v1`](../../test-vectors/evaluation-freeze/v1/) tiene congelaciones de una finalista confirmada con lo que la API lee al registrarlas, y de cada una su primer motivo de rechazo o su registro previo con su identidad y los estadísticos con los que se deflacta cada ventana, calculados fuera de `apps/api` y de `packages/contracts`. Desde el PR 3c2, `confirmed.json` de [`test-vectors/evaluation-oos/v1`](../../test-vectors/evaluation-oos/v1/) tiene el informe entero de una versión confirmada, y de una de demostración confirmada, sin datos fuera de muestra, con su identidad.

### La medición de las velas

Lo que el motor escribe una vez en `permanente/mediciones/velas/` de `buoh-investigacion`, con el SHA-256 de su JCS por nombre (ADR-0033 §7, precisión del PR 1b). No es un contrato de `packages/contracts`: solo la lee el agente, para la evidencia del PR 2, y `measurement_errors` de `research/python/buoh_research/candle_measurement.py` comprueba antes de escribirlo cada campo, y solo esos, sus recuentos enteros y coherentes y que sus decisiones son solo las del entrenamiento.

```text
CandleMeasurement: { format: "buoh-research-candle-measurement", format_version: 1,
  engine_version, engine_commit: commit | null, written_at_utc, duration_ms,
  candles: { search_id, period: { from_utc, to_utc }, timeframes: Timeframe[] },  # 1m, 5m y 15m
  decisions: { window: "train", deriv_entries, matched_entries, below_half: boolean | null,
               searches: { search_id, finalists, measured, rows: Row[] }[] },
  cost: { days, ticks, duration_ms, rss_start_bytes | null, peak_rss_bytes | null } }
Timeframe: { timeframe, deriv: { candles, paired }, buoh: { candles, paired, incomplete },
  equal: { open, high, low, close },                          # parejas con el mismo precio
  difference_bps: { open, high, low, close: Quantiles<"0.0000"> | null },
  decision_delay_ms: { next_interval, later, quantiles: Quantiles<entero> | null } }
Row: { candidate_number, timeframe, contract_type, matched_entries,
       deriv: { entries, trades, net_cents }, buoh: { entries, trades, net_cents } }
Quantiles: { p50, p90, p99, max }                             # de la muestra, sin interpolar
```

- **Las velas** son las de la búsqueda más reciente, en su período: las que cierra el anfitrión con cada serie, como las ve la estrategia; la de buoh, con el tick que la cierra, y la de Deriv que termina en el fin del período no llega a la estrategia. Cuentan solo las que caen enteras dentro de un intervalo del horario de su día, el de la serie de Deriv. Una pareja tiene el mismo inicio. `difference_bps` es la diferencia sin signo entre los dos precios, en diezmilésimas del de Deriv, con cuatro decimales. `decision_delay_ms` es lo que tarda en decidir cada vela de buoh después de su fin: en milisegundos, las que decide un tick del intervalo siguiente, y cuántas decide uno posterior, después de un intervalo sin ticks.
- **Las decisiones** son solo las del entrenamiento de cada búsqueda medida, con su latencia y `cost_scale` 1: de cada finalista, sus entradas, sus operaciones liquidadas y su resultado neto en centavos, con sus velas de Deriv (`deriv`) y con su versión en ticks (`buoh`). Una entrada va con la última vela que cerró en su instante o antes, y `matched_entries` cuenta las entradas en velas de Deriv que tienen una en velas de buoh en la vela con el mismo inicio y con el mismo lado, cada una para una sola. `below_half` es `matched_entries * 2 < deriv_entries`, o `null` sin entradas. `finalists` es lo que dice el registro del ciclo, y `measured`, las que el motor encontró en `permanente/estrategias/`, donde la repetición solo sube las definiciones de las finalistas; si un número tuviera más de una, la primera que se escribió (ADR-0033 §7, precisión del PR 1b).
- **El costo** es el de armar las velas de 1 minuto de buoh con los ticks del período de la búsqueda más reciente, en un recorrido nuevo: los días, los ticks, los milisegundos, la memoria residente del proceso al empezar (`VmRSS`), con lo que ya tenía cargado, y la más alta durante ese recorrido (`VmHWM`), cada una `null` si no la puede leer o, la más alta, volver a contar.
- **Sin precios:** solo recuentos, diferencias relativas, duraciones, memoria y resultados en centavos.

## Motor `shadow`

Los contratos del motor de señales `shadow` ([ADR-0026](adr/0026-motor-de-senales-shadow.md) §3, §6 y §7), en `packages/contracts/src/shadow.ts`: cuatro desde el PR 2 de su §13 y `ShadowPosition` desde su PR 7a, los cinco en su versión `1.0.0`, con su JSON Schema generado (`shadow-input`, `shadow-decision`, `signal-event`, `shadow-engine-status` y `shadow-position`). Los escribe `apps/signal-engine` desde el PR 3a de esa sección y los guarda en `buoh_senales` desde su PR 4, y las posiciones desde su PR 7a.

```text
Chain: { schema_version: "1.0.0", strategy_version_id,                  # la versión en shadow
         chain_number: 0.., previous_row_sha256: Sha256Hex | null, row_sha256: Sha256Hex,
         log_position: { sequence, log_number, segment_index, position } | null, instant_utc }
ShadowInput: Chain y, según input:
  time:               { deadlines: ("data_age" | "reopen_grace" | "schedule_change" | "utc_day")[] }
  batch_record:       { record: { record_class: "contract_offer" | "contract_quote" | "contract_rejected"
                                                | "trading_session",
                                  sequence, log_number, received_at_utc, record_sha256 } }
  activation:         { lifecycle_event_id, api_recorded_at_utc,
                        start: { indicators_from_utc, execution: { latency_ms: 0..5000, cost_scale: "1" } } }
  pause:              { lifecycle_event_id, api_recorded_at_utc, cause: "drift" | "owner_pause" }
  resume, retirement: { lifecycle_event_id, api_recorded_at_utc }
  integrity:          { cause: "integrity_incident" | "log_not_derivable", failed_check: IntegrityCheck | null }
  engine_unavailable: { unavailable_from_utc, unavailable_until_utc }
ShadowDecision: Chain, { versions: { data_view: "data-view-1.0.0", shadow_engine: "shadow-engine-1.0.0",
                                     strategy_evaluator: "strategy-evaluator-1.0.0",
                                     strategy_host: "strategy-host-1.0.0" },
  place: Place | null, quality_profile_id, quality_profile_sha256, source_schema_release,
  source_schema_sha256, processed_at_utc } y, según decision, lo de BacktestDecision sin decision_number
SignalEvent: { schema_version, signal_id: "sha256:<Sha256Hex>",
  strategy: { strategy_id, semantic_version, version_id }, decision: { chain_number: 1.., row_sha256 },
  entry: { chain_number: 1.., row_sha256 } | null,
  symbol: "R_100" | "frxXAUUSD", instant_utc, last_instant_utc, count: 1..,
  tick: Place, purchase_utc, expires_utc, contract,
  condition: { indicator_values: (Decimal | null)[] },          # 1..6, en el orden de la definición
  quality: { service_health, data_age_ms | null, tick_flags: ("after_unrecorded" | "delivery_delayed")[] },
  execution_mode: "shadow", evidence: { report_id, approval_audit_event_id },
  emission: "emitted" | "omitted", omit_cause: OmitCause | null }
ShadowEngineStatus: { schema_version, engine_version: "shadow-engine-1.0.0", execution_mode: "shadow",
  minute_utc, recorded_at_utc,
  sequences: { sequence, last_applied: { log_number, segment_index, position } | null }[],    # 0..8
  delay_ms: { decisions: 1.., mean, max } | null,
  versions: { strategy_version_id, running, stop_causes: StopCause[],
              integrity_checks: { check: IntegrityCheck, passes_again }[] }[] }             # 0..10
ShadowPosition: lo de BacktestPosition, con schema_version "1.0.0",
  entry_decision_number: 1.., close_decision_number: 1..,      # su entrar y su liquidar en la cadena
  exit: { cause: CloseCause, place, price }, liquidated_at_window_close: false,
  y { strategy_version_id, entry_row_sha256, close_row_sha256, signal_id }
```

- **La cadena.** Las entradas y las decisiones de una versión comparten la numeración, desde 0 y sin saltos: la fila 0 es su activación, y solo ella. `row_sha256` es `deriveShadowRowSha256`, el SHA-256 del JCS de la fila sin `row_sha256` ni `processed_at_utc`, el reloj del motor al decidir, que queda fuera para que la réplica dé el mismo hash. `previous_row_sha256` es el de la fila anterior, `null` solo en la 0. La posición en el log es la del último evento de la vista aplicado antes, en la secuencia en vivo de la versión, por su segmento y su posición en `source_event_index`, o `null` si no se aplicó ninguno; una decisión que tomó un dato está en el log de ese dato. El arranque desde `indicators_from_utc` (ADR-0026 §2) no deja filas: antes de la activación, el anfitrión aplica los datos, los registros de los lotes y los plazos con el orden del backtest (ADR-0024 §3 y §4), como en la prueba fuera de muestra, y no desde que el motor lee cada registro, como en vivo. Un registro de los lotes que el motor lee después de la activación es una entrada, aunque se recibiera antes: la réplica lo aplica en su fila, y no en el arranque.
- **Las entradas.** El paso del tiempo lleva las clases de su plazo, las de `nextDeadline` que caen en ese instante, en orden. Un registro de los lotes se nombra por su secuencia, su log, su recepción y el SHA-256 del JCS del registro, o de la incidencia `contract_rejected`, y no vale antes de su recepción. Una acción de la API, por el `event_id` de su `StrategyLifecycleEvent` y su hora en la API, y no vale antes de ella; la activación lleva el arranque de ADR-0026 §2, con los indicadores al menos 7 días antes de su hora en la API. Un incidente de integridad nombra la comprobación que falló (`SHADOW_INTEGRITY_CHECKS`: `event_object_sha256`, `event_object_size`, `live_checkpoint`, `replayed_row` y `segment_logical_sha256`), y un log que no se deriva, ninguna. La falta del motor lleva su intervalo, que no está vacío ni termina antes del instante de la entrada, como pide el evaluador.
- **Las causas.** `SHADOW_STOP_CAUSES` son las del backtest más `drift`, `integrity_incident`, `log_not_derivable`, `owner_pause`, `profile_mismatch` y `schema_incompatible`; `SHADOW_OMIT_CAUSES`, esas, `engine_unavailable` y las demás del backtest salvo `window_closing`; y `SHADOW_CLOSE_CAUSES`, las del backtest salvo `window_close`, porque `shadow` no cierra la ventana. `reanudar` va con `data_policy_met` u `owner_resume`.
- **Las decisiones** son las del evaluador, con las reglas de `BacktestDecision` («Backtest»), y la fila 0 nunca es una decisión. `processed_at_utc` de una fila de omisiones es el de la primera, no el de su escritura. `entrar` lleva siempre su vencimiento, porque `shadow` solo sigue ticks (ADR-0022 §2).
- **Las señales.** Una por cada `entrar`, `emitted`, y una por cada fila de omisiones de `entrar`, `omitted`, con su causa, cuántas agrupa y su primer y su último instante. Una omisión de `entrar` es la de una entrada que no llegó a darse, con el tick que la decidió, o la de una señal pendiente de un `entrar` anterior (`omitPending` del evaluador), que cita ese `entrar` en `entry`; una emitida no cita ninguno. `signal_expired` solo la da la segunda, y un `entrar` solo se cita con esa causa, con una detención o con `engine_unavailable`. El tick, la compra, el vencimiento y la condición son los de la señal: los de su `entrar`, o los que habría tenido la entrada que no se dio. El tick es de la secuencia del símbolo, la compra no va antes que él y el vencimiento va después de la compra. Cada valor de un indicador va en el texto decimal más corto que representa su binario64, sin exponente, sin ceros finales ni `-0` (`shortestDecimal`), o `null` si todavía no tiene valor. La calidad da la salud y la antigüedad del último dato en el instante de la fila, `null` sin ningún dato, y las marcas del tick, en orden. La evidencia es el `EvidenceReport` de la versión congelada (`deriveEvidenceReportId`) y la entrada de auditoría de su aprobación (`strategy_promoted`). `signal_id` es `deriveSignalEventId`, `sha256:` y el SHA-256 de su JCS sin `signal_id`: una identidad, no una firma.
- **El estado del servicio** describe un minuto, desde su segundo 0, y se guarda cuando termina. Lleva la última posición aplicada de cada secuencia que lee, en orden; el retraso medio, redondeado al milisegundo, al par, y el mayor, entre el instante y `processed_at_utc` de las decisiones del minuto; y cada versión, en orden: en marcha, sin causas abiertas, o detenida, con ellas en orden y, solo con `integrity_incident` abierto, cada comprobación que falló y si vuelve a pasar (ADR-0026 §4).
- **Las posiciones** (desde el PR 7a de ADR-0026 §13; su §7). Una por cada `liquidar`, nunca una orden, con los campos de `BacktestPosition` y sus reglas (`checkPositionRules`): los números de su `entrar` y de su `liquidar` son los de la cadena de la versión, el `entrar` va antes, y nunca es la fila 0. Llevan además la versión, el `row_sha256` de las dos decisiones y `signal_id`, la señal emitida de su `entrar`. `shadow` no cierra la ventana: `exit.cause` es una de `SHADOW_CLOSE_CAUSES`, y `liquidated_at_window_close`, `false`. Las guarda la tabla `positions` de `buoh_senales`, que comprueba que su `liquidar` es una fila de su cadena y que su señal es la de la fila que cita como su `entrar` (ADR-0026 §13, precisión del PR 7a).
- **Validación runtime:** como en «Backtest». Las pruebas de `packages/contracts/test/shadow.test.ts` fijan los hashes de las filas y las identidades de las señales con valores calculados fuera del paquete.

## Contratos futuros

`RiskPolicy`, `ExecutionIntent` y `ExecutionEvent` se definirán en sus fases. Los de la investigación de [ADR-0023](adr/0023-motor-de-investigacion.md) están en «Investigación». Los del backtest de [ADR-0024](adr/0024-semantica-del-backtest.md) están en «DataViewEvent» y «Backtest». Los de la evaluación de [ADR-0025](adr/0025-protocolo-estadistico.md) (`ResearchFamilyStats`, `ResearchCandidateFreeze`, `StrategyPreRegistration` y `EvidenceReport`) están en «Evaluación» desde el PR 3 de su §15; ADR-0025 suma también `validation_finalists` por serie a `ResearchSearchSpec`, y los estadísticos suficientes por serie y la PBO a `ResearchSearchSummary`, que ya están en su versión 1.0.0 («Investigación»). Los del motor `shadow` de [ADR-0026](adr/0026-motor-de-senales-shadow.md) (`ShadowInput`, `ShadowDecision`, `SignalEvent` y `ShadowEngineStatus`) están en «Motor `shadow`» desde el PR 2 de su §13, y `ShadowPosition`, desde su PR 7a. Sus conceptos no autorizan crear tablas, APIs o servicios en Fase 1.

## Versionado y compatibilidad

- Cambio aditivo compatible incrementa minor; cambio de semántica, tipo, requiredness, orden o canonicalización incrementa major.
- Contratos internos son estrictos y productores/consumidores se actualizan coordinadamente.
- Payload externo se preserva completo como raw; el adaptador extrae campos validados y tolera extras solo si el esquema fijado lo permite.
- Toda versión mayor conserva lector/replay mientras exista un dataset que la referencie, o documenta migración explícita sin sobrescribir originales. Así conviven hoy las incidencias 1.0.0, 2.0.0, 3.0.0 y 3.1.0. La 3.0.0 es la de las reglas de los lotes 4.0.0 y, desde el PR del catálogo de los horarios, también la de las 6.0.0; todavía no producía nada en producción cuando el PR 4d le sumó `candle_repeated` y el 5d1 `candle_missing` sin otra versión, como a las 4.0.0 su normalizador y el tamaño de sus partes. Desde el 5f, la parte del PR 5 que la publica en producción, cada cambio sube su versión: por eso el `tick_gap` del PR 6b llega con la 3.1.0 y las reglas de los lotes 4.1.0, que solo usan las historias, y las 4.0.0 no cambian. Conviven también los conjuntos de reglas 1.0.0, 2.0.0, 3.0.0 y, desde el PR 2a de ADR-0031, 5.0.0, los de los lotes 4.0.0, 4.1.0 y, desde el PR del catálogo de los horarios, 6.0.0, que solo cambia el normalizador de catálogo de las 4.0.0 y es mayor porque cambia el resultado de una entrada que las 4.0.0 ya definen, como las 5.0.0 con las 3.0.0, y los snapshots de catálogo 1.0.0 y 2.0.0, este con los normalizadores 2.0.0 y, desde la precisión del 2026-12-28 de ADR-0012 §7, 2.1.0. Ese normalizador no subió el snapshot a 2.1.0, aunque su esquema admite un valor más en `catalog_normalizer_version`: es lo único que cambia, el snapshot ya nombra su normalizador, y un lector anterior rechaza el documento igual con una versión que con otra. Lo eligió así el PR del arreglo urgente del 2026-12-28, por ser el menor cambio. `MarketTick` 1.1.0, una versión menor, solo suma el origen `history_download`, y la 1.0.0 sigue siendo la de la captura. Lo mismo `DatasetManifestCore` 1.1.0, que suma los registros de los lotes, con la 1.0.0 en la captura.
- La nota de cada minuto (`ResearchEngineNote`) sigue en la 2.0.0 con la fase `confirmation`, desde el PR 3d1 de [ADR-0033](adr/0033-busquedas-en-velas-hasta-shadow.md) §9: es otra excepción a la versión menor, con su motivo en «Investigación».
- TypeScript y futuro Python comparten JSON Schema generado y vectores.

## Oráculo inicial

[`test-vectors/market-data/v1`](../../test-vectors/market-data/v1/) es normativo para serialización lógica, hashes, calidad, salud y fallo de persistencia. Sus datos son sintéticos. (Precisión de [ADR-0030](adr/0030-captura-durante-un-fallo-de-r2.md) §5.) Su fallo de persistencia es el de una escritura que no se confirma: desde el PR de código de ADR-0030, el worker lo reproduce con el reintento de la escritura apagado. Las reglas 3.0.0 tienen su propio vector sintético, con las expectativas escritas a mano y el `dataset_id` fijado, en [`packages/domain/test/rules-3-0-0.test.ts`](../../packages/domain/test/rules-3-0-0.test.ts), y las 5.0.0, el suyo, en [`rules-5-0-0.test.ts`](../../packages/domain/test/rules-5-0-0.test.ts), que corren con `pnpm run test:vectors` bajo las mismas guardas de reloj, azar y red, como los de las reglas de los lotes 4.0.0, 4.1.0 y 6.0.0, en [`packages/domain/test/batch-rules.test.ts`](../../packages/domain/test/batch-rules.test.ts) y [`batch-series.test.ts`](../../packages/domain/test/batch-series.test.ts), y el de la publicación de sus datasets, en [`batch-publication.test.ts`](../../packages/domain/test/batch-publication.test.ts). Los de `StrategyDefinition`, en [`test-vectors/strategy-definition/v1`](../../test-vectors/strategy-definition/v1/), los comprueba `packages/contracts/test/strategy-definition.test.ts`, con su manifiesto, también con `pnpm run test:vectors`, y los de la biblioteca de indicadores 1.0.0, en [`test-vectors/strategy-indicators/v1`](../../test-vectors/strategy-indicators/v1/), los comprueba `packages/strategy-sdk/test/indicators.test.ts`, y los de los importes y la posición, en [`test-vectors/strategy-positions/v1`](../../test-vectors/strategy-positions/v1/), `packages/strategy-sdk/test/positions.test.ts`, y los del anfitrión, en [`test-vectors/strategy-host/v1`](../../test-vectors/strategy-host/v1/), con los perfiles de publicación equivalentes desde el PR 2a de ADR-0031, `packages/strategy-sdk/test/host.test.ts`, los tres también con su manifiesto y con `pnpm run test:vectors`. El verificador limita cada archivo a 8 MiB y cada manifiesto a 64 MiB declarados, rechaza paths absolutos, traversal y symlinks, y valida expectativas/perfiles además de checksums.
