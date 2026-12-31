# buoh

**buoh** será un bot algorítmico multiplataforma para investigar patrones, publicar señales trazables y, cuando supere sus puertas de seguridad y cumplimiento, ejecutar operaciones autorizadas sobre índices de Deriv y, después, sobre instrumentos de MetaTrader 5 en Deriv MT5 y Vantage. Su nombre, lenguaje visual y comportamiento se inspiran en un búho: observación paciente, visión nocturna y decisiones explicables.

> **Estado vigente:** consulta [`PROJECT_STATUS.md`](PROJECT_STATUS.md). Aún no se presume estrategia validada, rentabilidad demostrada ni integración de dinero real.

Este README es un resumen de navegación; no sustituye las fuentes canónicas indicadas en [`AGENTS.md`](AGENTS.md).

## Empieza aquí

Cualquier persona o motor de IA debe leer, en orden:

1. [`AGENTS.md`](AGENTS.md): reglas de trabajo y jerarquía de autoridad.
2. [`PROJECT_STATUS.md`](PROJECT_STATUS.md): estado vigente y siguiente tarea.
3. [Plan ejecutable de Fase 2](docs/plan/fase-2-laboratorio-y-bot-shadow.md), el de la fase actual: al empezar, las partes que pide `AGENTS.md` («Lectura obligatoria»).
4. Contratos, ADR y runbooks afectados por la tarea.

## Desarrollo actual

Fase 1 tiene contratos runtime (F1.1), normalización y calidad puras (F1.2), log raw-first, publicación y replay sobre PostgreSQL y almacenamiento S3-compatible locales (F1.3), las reglas de calidad 2.0.0 para fuentes como Deriv (F1.4a), y el catálogo y el adaptador público de Deriv, solo para escuchar, con su prueba en vivo (F1.4b). La sesión de ingesta reconecta con espera exponencial tras una desconexión, repara los cierres no registrados y recupera la historia del hueco con `ticks_history`, y `pnpm run data:smoke` la corre en memoria ([ADR-0015](docs/arquitectura/adr/0015-reconexion-recuperacion-y-salud-f1-5.md)). El comando `ingest` la corre de forma continua sobre PostgreSQL y el almacenamiento de objetos, con el cursor y el latido, y `pnpm run data:health -- --json` emite el `HealthReport` de esa captura desde fuera del proceso que ingiere, sin tomar el bloqueo ni escribir nada. La Fase 1 terminó el 2026-10-29 con la evidencia de su puerta de salida ([evidencia](docs/operacion/evidencia-puerta-fase-1.md)). La fase actual es la 2, el laboratorio y el bot *shadow*, y su [plan](docs/plan/fase-2-laboratorio-y-bot-shadow.md) empieza por llevar el sistema de datos a un servidor. El bot aún no emite señales ni ejecuta operaciones. En paralelo, la línea visual V1 dejó la marca, el sistema de diseño, prototipos web, móvil y de escritorio con datos ficticios, y el sitio oficial, que `render.yaml` publica en Render desde el 2026-10-27, sin indexar. El [estado del código](docs/arquitectura/estado-del-codigo.md) resume cómo se conectan las piezas, y la [especificación de pendientes](docs/plan/especificacion-de-pendientes.md), lo que falta.

```text
pnpm install
pnpm run verify
pnpm run test:vectors
pnpm run test:integration                       # requiere infra/compose.yaml
pnpm run data:replay -- --dataset <dataset_id>  # añade --verify-only para solo integridad
pnpm run data:smoke -- --live                   # prueba viva opt-in contra Deriv; no guarda nada
pnpm run data:health -- --json                  # HealthReport de una captura; no escribe nada
```

pnpm usa el runtime Node fijado por el proyecto. Consulta [`packages/contracts`](packages/contracts/) para los esquemas ejecutables, [`packages/domain`](packages/domain/) para la normalización y las reglas de calidad puras y [`apps/market-data-worker`](apps/market-data-worker/) para publicación y replay. [`apps/api`](apps/api/) es la API de buoh, que se construye en F2.3 ([ADR-0019](docs/arquitectura/adr/0019-api-cuentas-y-auditoria.md)). El entorno local está en el [runbook](docs/operacion/runbook-ingesta-de-datos.md#entorno-local-y-replay-f13).

## Propósito

Convertir hipótesis de trading en un ciclo controlado: datos verificables, estrategias versionadas, *backtests* reproducibles, señales auditables, simulación, ejecución autorizada y reconciliación. buoh perseguirá evidencia de rentabilidad neta y sostenibilidad, no promesas de ganancia.

Usaremos **Deriv** como denominación e integración objetivo. "Binary" se considera el nombre histórico indicado por el proyecto; la documentación actual de la plataforma y de sus APIs pertenece a Deriv.

## Producto: tres planos separados

1. **Investigación:** datos, hipótesis, experimentos y evidencia estadística.
2. **Señales:** eventos explicables y versionados, visibles en web y móvil, con estado `shadow`, `demo` o `real` claramente diferenciado.
3. **Ejecución:** un servicio de servidor aislado que recibe únicamente intenciones aprobadas, aplica límites de riesgo, se comunica con Deriv y reconcilia el resultado. Ninguna interfaz de usuario envía órdenes directamente al bróker.

La estrategia inicial de lanzamiento será un **bot de señales en modo shadow**: genera señales y posiciones hipotéticas con datos vivos, sin enviar órdenes. La ejecución demostrativa y luego real son fases deliberadas del producto, no funciones descartadas.

## Modelo de lanzamiento

buoh se valida primero para **uso propio** y después evoluciona hacia **suscriptores externos**. Las señales pagas y la ejecución con dinero real son objetivos comerciales explícitos: las puertas de calidad regulan el momento y alcance de su lanzamiento, pero no constituyen una prohibición de producto. Véase el [modelo de lanzamiento](docs/producto/modelo-de-lanzamiento.md).

## Límites no negociables

- No se promete, publicita ni presupone rentabilidad. El rendimiento siempre se presenta neto de supuestos, con período, muestra, *drawdown* y limitaciones.
- No se ejecuta una estrategia real por un único *backtest* favorable. Debe superar investigación, observación *shadow*, pruebas demo, controles operativos y revisión de cumplimiento.
- No se piden ni almacenan contraseñas de Deriv. Una futura vinculación usará OAuth con privilegios mínimos, intercambio de código en backend y cifrado de tokens. MetaTrader 5, previsto después de Fase 1, no ofrece OAuth: la contraseña de las cuentas propias la guarda solo su terminal y los servicios de buoh nunca la reciben ([ADR-0007](docs/arquitectura/adr/0007-varias-fuentes-y-metatrader-5.md)).
- No se gestionan fondos, depósitos o retiros de usuarios. buoh automatiza únicamente acciones explícitamente autorizadas en una cuenta conectada, si la jurisdicción y el proveedor lo permiten.
- No se usa lectura de pantalla, *screen scraping*, servicios de accesibilidad ni superposiciones que capturen o interfieran con otras aplicaciones.
- Toda orden debe ser idempotente, auditable, limitada por una política de riesgo y reversible mediante un interruptor de emergencia cuando el instrumento lo permita.

Las señales pagas, las señales con dinero real y la ejecución real son líneas de producto planificadas. Su habilitación requiere revisión legal y de cumplimiento específica a la jurisdicción y al modelo de distribución; esa revisión es una condición de lanzamiento seguro, no un bloqueo permanente. Esta documentación define ingeniería y control de producto, no asesoría legal o financiera.

## Clientes y plataformas

- **Web:** centro de investigación, control del bot, auditoría y administración de políticas.
- **Android e iOS:** clientes React Native para seguimiento, señales, estado de automatizaciones y autorizaciones seguras. iOS está previsto desde la arquitectura; no se promete una superposición global entre aplicaciones.
- **Windows (futuro):** cliente Tauri 2 que reutilizará dominio, contratos y diseño compartidos.

Una capa flotante seguirá siendo una capacidad Android opcional, pasiva y de consulta. Nunca será el mecanismo que dispara operaciones.

## Identidad de diseño

- **Carácter:** sereno, preciso, nocturno; no lúdico ni estimulante de sobreoperación.
- **Paleta:** la del logo del propietario: noche `#080F1B` como fondo, verde azulado `#24A598` como color de marca, crema `#EDECE0` para la palabra y la acción principal, y niebla `#F4F6FB` para el texto. La tipografía es Sen. La [guía de marca](docs/diseno/marca-buoh.md) tiene la paleta completa ([ADR-0011](docs/arquitectura/adr/0011-identidad-desde-el-logo-del-propietario.md)).
- **Accesibilidad:** contraste WCAG AA como mínimo, comprobado por pruebas; el color nunca será la única señal de ganancia, pérdida, riesgo o estado.
- **Datos vivos:** toda vista muestra símbolo, fuente, zona horaria, intervalo, frescura, modo de ejecución y calidad de datos.

## Documentos de decisión

- [Estado actual](PROJECT_STATUS.md)
- [Plan ejecutable de Fase 1](docs/plan/fase-1-fundacion-de-datos.md)
- [Plan ejecutable de Fase 2](docs/plan/fase-2-laboratorio-y-bot-shadow.md)
- [Visión y alcance](docs/producto/vision-y-alcance.md)
- [Roadmap por puertas de calidad](docs/producto/roadmap.md)
- [Modelo de lanzamiento y comercialización](docs/producto/modelo-de-lanzamiento.md)
- [Arquitectura objetivo](docs/arquitectura/arquitectura-objetivo.md)
- [ADR-0001: plataforma y stack](docs/arquitectura/adr/0001-plataforma-y-stack.md)
- [ADR-0002: señales y ejecución controlada](docs/arquitectura/adr/0002-senales-y-ejecucion-controlada.md)
- [ADR-0003: lenguajes y límites](docs/arquitectura/adr/0003-lenguajes-y-limites.md)
- [ADR-0004: pipeline y reproducción de datos de Fase 1](docs/arquitectura/adr/0004-pipeline-y-reproduccion-de-datos-fase-1.md)
- [ADR-0005: persistencia local, formato físico y log raw-first de F1.3](docs/arquitectura/adr/0005-persistencia-local-y-formato-fisico-f1-3.md)
- [ADR-0006: alojamiento productivo en Render](docs/arquitectura/adr/0006-alojamiento-en-render.md)
- [ADR-0007: varias fuentes y MetaTrader 5](docs/arquitectura/adr/0007-varias-fuentes-y-metatrader-5.md)
- [ADR-0008: línea visual, marca y clientes web](docs/arquitectura/adr/0008-linea-visual-marca-y-clientes-web.md)
- [ADR-0009: prototipo móvil](docs/arquitectura/adr/0009-prototipo-movil.md)
- [ADR-0010: prototipo de escritorio](docs/arquitectura/adr/0010-prototipo-de-escritorio.md)
- [ADR-0011: identidad desde el logo del propietario](docs/arquitectura/adr/0011-identidad-desde-el-logo-del-propietario.md)
- [ADR-0012: catálogo y adaptador público de Deriv (F1.4b)](docs/arquitectura/adr/0012-catalogo-y-adaptador-publico-de-deriv.md)
- [ADR-0013: publicación del sitio oficial en Render](docs/arquitectura/adr/0013-publicacion-del-sitio-en-render.md)
- [ADR-0014: skills de terceros para el agente de Kiro](docs/arquitectura/adr/0014-skills-de-terceros-para-el-agente.md)
- [ADR-0015: reconexión, recuperación de historia y salud (F1.5)](docs/arquitectura/adr/0015-reconexion-recuperacion-y-salud-f1-5.md)
- [ADR-0016: alojamiento del sistema de datos en Render y Cloudflare R2](docs/arquitectura/adr/0016-alojamiento-del-sistema-de-datos.md)
- [ADR-0017: punto de control de la derivación en vivo (F2.1)](docs/arquitectura/adr/0017-punto-de-control-de-la-derivacion-en-vivo.md)
- [ADR-0018: sistema de datos en producción (F2.2)](docs/arquitectura/adr/0018-sistema-de-datos-en-produccion.md)
- [ADR-0019: API, cuentas y auditoría (F2.3)](docs/arquitectura/adr/0019-api-cuentas-y-auditoria.md)
- [ADR-0020: datasets vivos (F2.5)](docs/arquitectura/adr/0020-datasets-vivos.md)
- [ADR-0021: mercados reales y fuentes de investigación (F2.5b)](docs/arquitectura/adr/0021-mercados-reales-y-fuentes-de-investigacion.md)
- [ADR-0022: modelo de estrategia (F2.6)](docs/arquitectura/adr/0022-modelo-de-estrategia.md)
- [ADR-0023: motor de investigación y su VPS (F2.6b)](docs/arquitectura/adr/0023-motor-de-investigacion.md)
- [ADR-0024: semántica del backtest (F2.7)](docs/arquitectura/adr/0024-semantica-del-backtest.md)
- [ADR-0025: protocolo estadístico (F2.8)](docs/arquitectura/adr/0025-protocolo-estadistico.md)
- [ADR-0026: motor de señales `shadow` (F2.9 y F2.10)](docs/arquitectura/adr/0026-motor-de-senales-shadow.md)
- [ADR-0027: panel del motor en la sección Laboratorio](docs/arquitectura/adr/0027-panel-del-motor.md)
- [ADR-0028: producción en un VPS de OVHcloud](docs/arquitectura/adr/0028-produccion-en-un-vps-de-ovhcloud.md)
- [ADR-0029: reintento de los huecos de la captura](docs/arquitectura/adr/0029-reintento-de-los-huecos-de-la-captura.md)
- [ADR-0030: la captura durante un fallo de R2](docs/arquitectura/adr/0030-captura-durante-un-fallo-de-r2.md)
- [ADR-0031: historia de las paradas previstas de la captura](docs/arquitectura/adr/0031-historia-de-las-paradas-previstas.md)
- [ADR-0032: pantallas más ligeras](docs/arquitectura/adr/0032-pantallas-mas-ligeras.md)
- [ADR-0033: las búsquedas en velas hasta `shadow`](docs/arquitectura/adr/0033-busquedas-en-velas-hasta-shadow.md)
- [Plan de la línea visual V1](docs/plan/linea-visual-v1.md)
- [Guía de marca](docs/diseno/marca-buoh.md)
- [Concepto de interfaz](docs/diseno/concepto-de-interfaz.md)
- [Sitio oficial](docs/diseno/sitio-oficial.md)
- [Funciones y disponibilidad](docs/producto/funciones-y-disponibilidad.md)
- [Contratos de dominio y eventos](docs/arquitectura/contratos-de-dominio.md)
- [Estado del código](docs/arquitectura/estado-del-codigo.md)
- [Flujo de gráficos](docs/diseno/flujo-de-graficas.md)
- [Especificación de pendientes](docs/plan/especificacion-de-pendientes.md)
- [Decisiones vigentes](docs/gobierno/decisiones-vigentes.md)
- [Historial de entregas](docs/plan/historial-de-entregas.md)
- [Seguridad y rigor cuantitativo](docs/gobierno/seguridad-y-rigor-cuantitativo.md)
- [Protocolo de validación de estrategias](docs/gobierno/protocolo-de-validacion-de-estrategias.md)
- [Operación y control de riesgo](docs/gobierno/operacion-y-control-de-riesgo.md)
- [Runbook de ingesta de datos](docs/operacion/runbook-ingesta-de-datos.md)
- [Guía de contribución](CONTRIBUTING.md)

## Fuentes de plataforma

- [Resumen de APIs de Deriv](https://developers.deriv.com/docs/intro/api-overview/)
- [Datos de ticks de Deriv](https://developers.deriv.com/docs/data/ticks/)
- [Compra de contratos mediante WebSocket](https://developers.deriv.com/docs/trading/buy/)
- [Canal WebSocket demo de Deriv](https://developers.deriv.com/docs/options/ws-demo/)
- [Autenticación de Deriv](https://developers.deriv.com/docs/intro/authentication/)
- [OAuth 2.0 con PKCE de Deriv](https://developers.deriv.com/docs/intro/oauth/)
- [Ventanas `TYPE_APPLICATION_OVERLAY` de Android](https://developer.android.com/reference/android/view/WindowManager.LayoutParams)
- [Guías de revisión de App Store](https://developer.apple.com/app-store/review/guidelines/)

El contenido de las fuentes externas fue reformulado para cumplir con las restricciones de licencia.
