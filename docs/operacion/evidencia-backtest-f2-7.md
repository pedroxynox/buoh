# Evidencia de F2.7: las repeticiones en producción

Evidencia del PR 7 de [ADR-0024](../arquitectura/adr/0024-semantica-del-backtest.md) §12 para `F2-BACKTEST-001` y `F2-AUDIT-001` (backtests) ([plan de Fase 2](../plan/fase-2-laboratorio-y-bot-shadow.md)): la repetición en `apps/backtest`, en el VPS, de las 50 finalistas de la primera búsqueda del motor, con su paridad, su duración, su memoria y las comprobaciones de ADR-0024 §11 que se hacen en el VPS, y el resumen de esa búsqueda ([evidencia de F2.6b](evidencia-motor-f2-6b.md), «La primera búsqueda»). Con ella, F2.7 está hecho, aunque F2.6b siga en curso (plan de Fase 2, §9, precisión del PR 7 de ADR-0023).

Estas repeticiones son investigación, no evidencia de desempeño: corrieron en el VPS (`runner: "vps"`), y la réplica de la API llega con F2.8 (ADR-0024 §9). Este documento no trae secretos, direcciones del VPS ni las métricas de las finalistas.

## Cómo se midió

- **El agente**, con el token `agente-investigacion` ([runbook del motor](runbook-motor-de-investigacion.md), «El diagnóstico»): hacia las 19:26 UTC del 2026-12-09 listó `permanente/` y `estado/` de `buoh-investigacion`; leyó cada objeto de `permanente/`, el mayor de 65 228 bytes, y comprobó los `BacktestSpec` y los `BacktestResult` con sus JSON Schema; y leyó los estados del motor (`research-engine-status`) y el registro del ciclo (`buoh_research.journal`). Hacia las 20:55 UTC buscó el resumen de la búsqueda en `estado/`.
- **El propietario** leyó el 2026-12-09 en el VPS (el agente no entra en el VPS, ADR-0023 §8): `journalctl -u buoh-backtest` del 2026-12-08 a las 13:00 al 2026-12-09 a las 16:30 UTC; `journalctl -k` del 2026-12-09 de las 01:00 a las 03:30 UTC, contando las líneas con `oom`; y los permisos de `buoh-backtest` con `systemd-run`, con el usuario, los grupos y las rutas de su unidad («Las comprobaciones de §11 en el VPS»).

## Las repeticiones

La búsqueda es la de final fijo ([evidencia de F2.6b](evidencia-motor-f2-6b.md), «La primera búsqueda»): R_100, con ticks, `search_id` `sha256:383cdaa5d1859ee980ce848bc74d6961dca11dea3ce2eba6b9b906415318d424`, con el motor de `5ced25d` y una latencia de 1000 ms. Por eso cada finalista lleva seis `BacktestSpec` (ADR-0024 §6 y §10), todos con los indicadores desde el 2026-02-13:

| Ventana | `cost_scale` | `latency_ms` | `BacktestSpec` |
|---|---|---|---|
| Entrenamiento, del 2026-02-15 al 2026-05-16 | 1 | 1000 | 50 |
| Validación, del 2026-05-16 al 2026-06-15 | 1 | 1000 | 50 |
| Validación, variante de latencia | 1 | 0 | 50 |
| Validación, variante de latencia | 1 | 2000 | 50 |
| Validación, variante de costos | 1.5 | 1000 | 50 |
| Validación, variante de costos | 2 | 1000 | 50 |

- **Los resultados**: 300 `BacktestResult`, los 300 `completed`, sin `error_code`, cada uno con una parte de decisiones y una de posiciones, corridos en el VPS con Node v24.22.0. El `backtest_id` de cada uno es el SHA-256 de uno de los 300 `BacktestSpec` de `permanente/`.
- **`permanente/`** tenía 837 objetos: el informe semanal del 2026-12-07 y 836 de las repeticiones, que son los 300 `BacktestSpec`, los 300 resultados y 236 partes. Los resultados nombran 600 partes; las que son iguales byte a byte comparten nombre, su SHA-256, y cada una de las 236 está en `permanente/`. Los 836 suman 21 906 909 bytes, y las partes, 1 611 976.
- **Las seis tandas**, una por encargo de 50 `BacktestSpec` (ADR-0024 §9). La unidad `buoh-backtest` arrancó seis veces, una por encargo, y ninguna sin uno. Cada tanda se subió a `permanente/` y se registró en los 2 minutos y pico entre el final de un encargo y el principio del siguiente:

| Encargo, según `journalctl` | Tiempo de reloj | CPU | Máximo de memoria | Subida a `permanente/` | Objetos |
|---|---|---|---|---|---|
| 01:01:27 a 03:26:54 | 2 h 25 min 27,336 s | 3 h 2 min 50,504 s | 512M | 03:27:00 a 03:29:15 | 174 |
| 03:29:16 a 05:53:10 | 2 h 23 min 53,866 s | 3 h 1 min 43,287 s | 186.9M | 05:53:19 a 05:55:24 | 136 |
| 05:55:26 a 08:26:57 | 2 h 31 min 31,030 s | 3 h 12 min 34,288 s | 112.6M | 08:27:00 a 08:28:58 | 114 |
| 08:28:59 a 11:00:20 | 2 h 31 min 20,933 s | 3 h 6 min 28,813 s | 108M | 11:00:23 a 11:02:31 | 136 |
| 11:02:33 a 13:32:17 | 2 h 29 min 44,283 s | 3 h 8 min 49,238 s | 108.1M | 13:32:18 a 13:34:34 | 124 |
| 13:34:35 a 15:57:25 | 2 h 22 min 49,828 s | 2 h 51 min 45,864 s | 107M | 15:57:28 a 15:59:33 | 152 |

Todas las horas son del 2026-12-09, en UTC. Los seis encargos terminaron con «Deactivated successfully». Cada tanda tiene 50 `BacktestSpec`, 50 resultados y 100 partes, y sube menos de 200 objetos porque las partes iguales a una ya subida no se vuelven a subir.

## La paridad

- **Sin diferencias.** El registro del ciclo escrito a las 18:04:33.793 UTC del 2026-12-09 lleva `parity_mismatches` vacío y la búsqueda con `replaying` en `false`. Con la primera diferencia, el motor anota su versión allí y sube el registro a `estado/` (`_mismatch`, en `buoh_research/cycle.py`). Como los 300 resultados son `completed`, los 100 de entrenamiento y de validación sin variante se registraron con `match`, y las 200 variantes, con `not_compared` (ADR-0024 §9 y §10). Es una deducción: el agente no lee los registros de la API, porque `buoh_agente` no lee las filas de `buoh_api` ([ADR-0019](../arquitectura/adr/0019-api-cuentas-y-auditoria.md) §7).
- **Sin errores.** Los estados del motor de las 01:01:27 a las 15:02:47 UTC tienen la búsqueda en la etapa `summary` y ningún error, ni `internal`, que el motor cuenta con un backtest que no registra, ni `api_rejected`. El de las 15:59:37 UTC ya no tiene búsqueda en curso, sin errores, y el de las 16:00:30 UTC tampoco, con 97 304 576 bytes de memoria anónima. Desde las 16:00 UTC, los `api_rejected` de cada hora son, por lo que se deduce, porque el estado solo guarda códigos, los de las demás entradas de la agenda, que la API rechaza hasta que termine la verificación de la historia de R_100 ([runbook del motor](runbook-motor-de-investigacion.md), «La primera preparación»).

## El resumen de la búsqueda

Existe. El registro del ciclo de las 18:04:33.793 UTC tiene la búsqueda con `status` `interrupted`, su resumen (`summary_sha256` `3967986f2c895e4a58954b418fec1a6fb28bed37825c1988452e60509f4b630b`), 50 finalistas, el control `shuffled` en `not_computed`, 230 480 candidatas evaluadas, el principio a las 13:29:30.307 UTC del 2026-12-06 y el final en su último punto de control, a las 12:46:47.474 UTC del 2026-12-08. El registro guarda el hash del resumen cuando la API lo registró, y `interrupted`, no `elsewhere`, dice que lo registró este motor (`buoh_research/cycle.py`). Además, la API solo registra la repetición de una finalista de una búsqueda con su resumen (ADR-0024 §10).

El resumen mismo no está en `estado/`: el motor lo guarda en el disco del VPS y lo registra en la API. Su PBO no se leyó en él; la de la serie `market` en su punto de control de las 05:24:54.682 UTC era 976 845 millonésimas ([evidencia de F2.6b](evidencia-motor-f2-6b.md), «La primera búsqueda»).

## La duración

Los seis encargos tardaron de 2 h 22 min 49,828 s a 2 h 31 min 31,030 s, y los 300 backtests, del 2026-12-09 a las 01:01:27 a las 15:57:25 UTC, unas 14 h 56 min. `RuntimeMaxSec=12h`, que este PR revisa con la duración medida (ADR-0024 §9), se queda: el encargo más largo usó un 21 % del plazo. Cada encargo usó más CPU que tiempo de reloj, así que a ratos ocupó más de un núcleo.

## La memoria

- **`buoh-backtest`**, con `MemoryMax=512M`: el máximo de cada encargo («memory peak» de systemd) fue de 107M a 186.9M, salvo el del primero, 512M, el tope. Ese máximo cuenta también la caché de páginas, que el kernel libera antes de matar un proceso. No murió ninguno: los seis encargos terminaron con «Deactivated successfully», con sus 50 resultados `completed`, y `journalctl -k` de las 01:00 a las 03:30 UTC no tiene ninguna línea con `oom`. La memoria anónima de `apps/backtest` no se separó de la caché; en el PR 4c, en local, un encargo de 50 con 30 días sintéticos llegó a 484,9 MiB de memoria residente (ADR-0024 §12). `MemoryMax=512M` se queda, porque ningún encargo falló, y su memoria anónima se mide en el VPS (`PROJECT_STATUS.md`, «Quedan abiertos de las entregas hechas»).
- **El motor**, mientras esperaba los encargos: 785 788 928 bytes de memoria anónima en todos sus estados de las 01:01:27 a las 15:02:47 UTC, con `MemoryMax=6G`.

## Las comprobaciones de §11 en el VPS

| Comprobación | Resultado |
|---|---|
| `buoh-backtest`, con el usuario, los grupos y las rutas de su unidad (`systemd-run` con `User=buoh-backtest`, `SupplementaryGroups=buoh-vista`, `ProtectSystem=strict`, `ReadWritePaths=`, `ReadOnlyPaths=` e `InaccessiblePaths=` de `buoh-backtest.service`) | `cache`: lee, no escribe; `encargos/encargos`, `encargos/en-curso` y `encargos/resultados`: lee y escribe; `trabajo` y `estado`: no lee ni escribe; `/etc/buoh-motor/credenciales`: no lee. Escribe en `encargos/encargos` y `encargos/en-curso` porque mueve cada encargo a «en curso» antes de empezar (§9; `preparar.sh`, `carpetas`) |
| Un encargo corre la versión de su búsqueda | Cada encargo nombra la versión del motor de su búsqueda (§9), y `backtest.sh` corre el `apps/backtest` de esa versión, si está instalada (`infra/vps-investigacion/backtest.sh`); `apps/backtest` rechaza con `version_unsupported` un encargo de otra versión que la suya (`OtherVersionError`, en `apps/backtest/src/encargo.ts`). Ninguno de los seis encargos se rechazó: los 300 son `completed` |
| Un encargo terminado no vuelve a arrancar la unidad | Seis arranques para seis encargos, y ninguno después del último hasta las 16:30 UTC |

Una primera prueba de permisos, con `sudo -u buoh-backtest`, dio «no lee» también en la caché: `sudo` no aplica las rutas ni los grupos de la unidad, así que no sirve para esto, y se repitió con `systemd-run`. Lo demás de §11 en el VPS (el actualizador, las pruebas con `--ignore-scripts`, el aislamiento de la unidad, el encargo que quedó en curso y los códigos de cada fallo de systemd) lo comprueban CI y sus pruebas (`scripts/vps-investigacion.test.mjs`, `infra/vps-investigacion/comprobar-unidades.sh`, `research/python/tests/test_updater.py`, `apps/backtest/test/encargo.test.ts` y `apps/backtest/test/repeticion.test.ts`, y el trabajo de las pruebas sin red de `.github/workflows/verify.yml`), y en producción no ocurrió ningún fallo.

## El costo

Las repeticiones escribieron 836 objetos en `buoh-investigacion`, operaciones de clase A dentro de los millones que ya se cobran, y 21,9 MB, dentro de los 10 GB gratuitos. Las lecturas del agente para esta evidencia fueron unas 1300 de clase B: menos de 0,01 USD ([evidencia de F2.6b](evidencia-motor-f2-6b.md), «El costo»).

## Límites

- **La paridad** se deduce del registro del ciclo y de los estados, sin leer los registros de la API.
- **El máximo de memoria** de systemd cuenta la caché de páginas: no dice cuánta memoria anónima usó `apps/backtest`, ni por qué el primer encargo llegó al tope.
- **El resumen** no se leyó, ni su PBO: se sabe que existe por el registro del ciclo y por los registros de la API que lo exigen.
- **Los permisos** no se probaron en `encargos/` ni en `encargos/preparando`, que `buoh-backtest` solo lee (`preparar.sh`, `carpetas`).
