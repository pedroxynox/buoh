# ADR-0032: Pantallas más ligeras: Mercados, Datos, Laboratorio y Motor

- **Estado:** Aceptada
- **Fecha:** 2026-12-17
- **Ámbito:** Fase 2: las pantallas de `apps/web` con datos reales (`F2-UI-001`) y lo que la sección Laboratorio muestra del motor (`F2-RESEARCH-001`, [ADR-0027](0027-panel-del-motor.md)). Amplía `apps/web`, `apps/api` y `packages/contracts`, que ya están en el corte del [plan de Fase 2](../../plan/fase-2-laboratorio-y-bot-shadow.md) (§6), sin dependencias nuevas.
- **Decisores:** Propietario de buoh (aligerar Mercados, Datos y Laboratorio, con la sección Motor aparte, las ventanas flotantes, las páginas de 20 datasets y de 10 repeticiones, y el glosario en su propia página, con lo que le recomendó el agente, decididos el 2026-12-17; fusionar los PR sin esperar al día 8 de la mudanza, decidido el mismo día), a propuesta de la dirección técnica (lo demás).
- **Precisa:** la aceptación de `F2-UI-001` en Datos y en Mercados (plan de Fase 2, §7); [ADR-0019](0019-api-cuentas-y-auditoria.md) §8, con un resumen de cada secuencia en `GET /api/v3/datos/datasets` y su lista por páginas numeradas de 20 en `GET /api/v3/datos/datasets/{sequence}?page=<n>` (§2), en lugar de las páginas de 200 de su precisión del PR de las páginas de Datos; [ADR-0024](0024-semantica-del-backtest.md) §12, PR 6, «Las rutas», con las repeticiones de cada búsqueda por páginas de 10 en lugar de la lista de las 500 más nuevas, y §10, «El Laboratorio», con las 5 finalistas en la fila de su búsqueda (§5); y [ADR-0027](0027-panel-del-motor.md) §6, con el panel en su propia sección, Motor, en «La pantalla» (§4), la ayuda en su propia página, en «El historial, el informe y la ayuda» (§6), y la tarjeta de las 5 finalistas en la fila de su búsqueda, con su botón a la ventana flotante, en «Las 5 finalistas» (§5).

## Resumen para el propietario

- **Qué decide.** Mercados abre con el catálogo de Deriv cerrado, y se despliega con un clic. Datos muestra primero un resumen de cada secuencia y, al abrir una, sus datasets de 20 en 20, en páginas con número; el identificador y el detalle de las incidencias pasan a una ventana flotante, y cada fila con incidencias lleva una marca con cuántas tiene. El motor pasa a su propia sección, «Motor», debajo de Laboratorio. Laboratorio queda con las búsquedas, las repeticiones y las finalistas, los informes y las versiones: la especificación de una búsqueda y el resultado de una repetición se ven en una ventana flotante, y las repeticiones se abren por búsqueda, de 10 en 10. «Qué significa cada término» pasa a su propia página.
- **Para qué.** Hoy Datos pide hasta 200 datasets de cada secuencia al abrirse, más de mil filas, y Laboratorio pone todo en una sola página muy larga. Así cargan menos y se leen mejor.
- **Lo que no cambia.** El motor no lee la web, sino la API, y sus rutas no cambian. Ningún dato se borra ni se esconde del todo: el identificador y las incidencias siguen a un clic, como pide la regla de no ocultar los problemas de calidad.
- **Costo.** Ninguno nuevo: Datos y las repeticiones leen solo PostgreSQL, como hoy, y el catálogo se pide solo al abrirlo.
- **Riesgo.** No hay llaves, permisos ni datos nuevos, y no cambia nada de dinero real. Los PR de código despliegan la API y la web en el VPS de producción: decidiste fusionarlos sin esperar al día 8 de la mudanza, aunque, durante esos 7 días, un fallo de la web de más de 30 minutos sin arreglo lleva a presentarte la vuelta atrás.
- **Qué apruebas al fusionarla.** Todo lo de arriba y el orden de sus PR (§8).

## Contexto

El propietario pidió el 2026-12-17 aligerar tres pantallas ([decisiones vigentes](../../gobierno/decisiones-vigentes.md), «Pantallas más ligeras»). Lo que hacen hoy, en `main` después del PR #253:

- **Mercados** muestra el gráfico de R_100 o del oro y, debajo, el catálogo de Deriv entero, con todos sus instrumentos y la insignia «Se captura» en R_100 y en el oro (`CAPTURED_SYMBOLS` en `MercadosReal.tsx`), abierto y al final de la página, y lo pide al abrirla y cada 30 minutos (`CATALOG_REFRESH_MS`, [concepto de interfaz](../../diseno/concepto-de-interfaz.md) §11).
- **Datos** pide `GET /api/v2/datos/datasets`, que trae hasta 200 datasets de cada secuencia (`DATA_DATASETS_LIMIT`), y dibuja una tabla por secuencia, con las columnas «Identificador» e «Incidencias» (concepto de interfaz §14).
- **Laboratorio** reúne en una página el motor, sus búsquedas, las 5 finalistas de la búsqueda elegida, las repeticiones, los informes, «Qué significa cada término» y las versiones (`LaboratorioReal.tsx`). El detalle de una búsqueda y el de una repetición se despliegan debajo de su tabla. Las repeticiones llegan de `GET /api/v1/laboratorio/backtests`, las 500 más nuevas (`LABORATORY_BACKTESTS_MAX`), y cada búsqueda registra unas 300, así que la lista solo alcanza la última búsqueda y parte de la anterior (`truncated`).

## Decisión

### 1. Mercados: el catálogo, cerrado

- El catálogo de Deriv va cerrado, en una línea con su título y lo que es, y se abre y se cierra con un clic, con el estado abierto o cerrado dicho también para el lector de pantalla.
- La página no pide el catálogo hasta que se abre por primera vez. Abierto, lo vuelve a pedir con la misma cadencia de hoy; cerrado, no lo pide.
- Abierto muestra lo de hoy, con su versión, su fecha, su release de esquemas y su `content_sha256`, con la insignia «Se captura» de hoy, y suma una caja para buscar por símbolo o por nombre, sin distinguir mayúsculas ni tildes.
- (Precisión de `F2-UI-001`.) El catálogo con su versión y su fecha se muestra al abrirlo.

### 2. Datos: un resumen por secuencia y páginas de 20

- **El resumen.** La página abre con una tarjeta cerrada por secuencia, con su nombre, su intervalo y, en una línea, cuántos datasets tiene, cuándo se publicó el último, cuántos pasaron la verificación en los dos modos, cuántos fallaron alguna o la esperan, y cuántos tienen alguna incidencia. Al abrir una, pide su página 1.
- **Las páginas.** De 20 datasets, del más nuevo al más viejo, en el orden de hoy (por `published_at_utc` y, a igual hora, por `publication_id`, de mayor a menor), numeradas desde 1. Debajo de la tabla, «Anterior», los números y «Siguiente», con la página que se ve marcada y, si hay muchas, la primera, la última y las cercanas a la actual. Las páginas leídas se guardan mientras la página sigue abierta, como hoy. Un dataset nuevo entra arriba, así que una página que se vuelve a pedir puede correrse una fila; la vista dice la hora de su lectura, como hoy.
- **La tabla.** Las columnas «Publicado», «Período», «Origen», «Registros», «Final» y «Verificación», como hoy, y «Detalle», con un botón «Ver detalle» y, si el dataset tiene incidencias, una insignia con texto e icono, como «3 incidencias». Sin «Identificador» ni «Incidencias».
- **El detalle**, en una ventana flotante (§3): el `dataset_id` entero, con un botón para copiarlo, las incidencias por tipo y gravedad, con los textos de hoy, y los demás datos de su fila.
- **La API.** `GET /api/v3/datos/datasets` da el resumen de cada secuencia, sin datasets, y `GET /api/v3/datos/datasets/{sequence}?page=<n>` da una página de 20, con su número, cuántas páginas hay y cuántos datasets tiene la secuencia. Una página después de la última devuelve la lista vacía con esos totales, para que la web vaya a la última, y una secuencia sin datasets publicados es `not_found`. Las dos leen `buoh_datasets` con `buoh_api_lectura`, como hoy, con sesión y sin el token CSRF. Cambia el mensaje, así que es `/api/v3/`, y la ruta de `/api/v2/` desaparece en el mismo commit (ADR-0019 §6): solo la lee la web. Los nombres de los campos los fijan el PR 5 y los [contratos de dominio](../contratos-de-dominio.md).
- (Precisión de `F2-UI-001`.) Datos muestra el identificador y las incidencias por tipo y gravedad en el detalle de cada dataset, y en su fila, cuántas incidencias tiene.
- (Precisión del PR 5.) En el resumen de cada secuencia, «cuántos fallaron alguna o la esperan» son dos conteos: los que tienen una última verificación `failed` en algún modo (`failed_count`), y los demás que no pasaron los dos, porque esperan un modo o terminaron sin resultado (`pending_count`), con los que pasaron los dos (`verified_count`) suman los de la secuencia. Los símbolos y las reglas de cada dataset, que la lista de antes decía debajo de todas las tablas, están en su detalle, con su secuencia y la hora de cada verificación. El intervalo de cada secuencia va en su tarjeta, debajo del resumen, abierta o cerrada. El paso que pide la última página si la pedida pasa de ella (`loadPageOrLast`) es el de las repeticiones, que pasa a `apps/web/src/components/Paginas.tsx` para que lo usen las dos ([concepto de interfaz](../../diseno/concepto-de-interfaz.md) §14).

### 3. La ventana flotante

Una sola, en `apps/web`, para el detalle de un dataset, de una búsqueda y de una repetición:

- Es un `<dialog>` modal del navegador, con su título y una ✕ con texto para el lector de pantalla. Se cierra con la ✕, con Esc o con un clic fuera, y devuelve el foco al botón que la abrió.
- La página de detrás no se mueve, y el contenido largo se desplaza dentro de la ventana. Por debajo de 960 px ocupa la pantalla entera.
- Sin animación si el sistema pide reducir el movimiento (concepto de interfaz §5).
- Lo que va dentro es lo que hoy se despliega debajo de la tabla, con sus estados de carga, error y vacío. Una cifra de desempeño sigue con su bloque de contexto (concepto de interfaz §4, «Métrica con contexto»).

### 4. La sección Motor

- Va en el menú debajo de Laboratorio, con su icono, en `/motor/`, y por debajo de 960 px en «Más». Muestra datos reales en la web servida por la API, así que allí no lleva la marca «Datos ficticios».
- Muestra la tarjeta «Motor de investigación» de hoy, entera: la salud en una frase, el camino de la búsqueda, el avance y el pronóstico, la agenda, la memoria y el disco del VPS, la velocidad, los errores de la última hora, los datasets que dejó fuera y los datos que puede usar el motor (puntos 1 a 7 y 10 de ADR-0027 §1). Los pide y los cuenta como hoy (ADR-0027 §6, «La pantalla»).
- En `apps/web/out`, el escritorio, que hoy no muestra el motor, la sección dice que el motor solo se ve en la web servida por la API, con la marca «Datos ficticios», sin datos y sin llamar a la API (`F2-UI-001`).

### 5. Laboratorio

- **Las búsquedas.** La tabla de hoy, sin «Identificador». «Ver especificación y resumen» abre la ventana flotante con el detalle de hoy: el mercado, lo que puede probar y el resumen, con su identidad entera.
- **Las repeticiones y las finalistas.** Una fila cerrada por búsqueda con resumen, las únicas que tienen finalistas, con su mercado, su registro y su resultado. Al abrirla muestra la tarjeta de sus 5 finalistas (ADR-0027 §6, «Las 5 finalistas») y sus repeticiones, sin «Identificador», de 10 en 10, en páginas numeradas como las de Datos (§2). «Ver resultado y contexto», y «Ver su repetición» en una finalista, abren la ventana flotante con el detalle de hoy.
- **La API.** `GET /api/v1/laboratorio/busquedas/{id}/repeticiones?page=<n>` da una página de 10 repeticiones de la búsqueda, de la más nueva a la más vieja por su hora de registro, con su número, cuántas páginas hay y cuántas tiene, de `research_backtests`, sin leer `permanente/`, con sesión y la misma regla de cuenta que las demás rutas del Laboratorio (ADR-0023 §14, PR 6a). Una página después de la última devuelve la lista vacía con esos totales, y una búsqueda que no es de la cuenta es `not_found`. `GET /api/v1/laboratorio/backtests` desaparece en el mismo commit, porque solo la lee la web; `/backtests/{id}` sigue igual. Los nombres de los campos los fijan el PR 4 y los contratos de dominio.
- (Precisión del PR 4.) Las páginas de repeticiones leídas no se guardan, a diferencia de las de Datos (§2): cada una se vuelve a pedir, con la hora de su lectura, y cuesta una consulta de 10 filas. Mientras llega otra, o si falla, sigue a la vista la que se veía, con sus números ([concepto de interfaz](../../diseno/concepto-de-interfaz.md) §17).
- **El motor detrás.** La lista de búsquedas sigue marcando la que está en curso y se vuelve a pedir cuando cambia (ADR-0027 §6, precisión del PR 4a), así que Laboratorio sigue pidiendo `GET /api/v1/laboratorio/motor` cada 30 segundos con la página a la vista, sin mostrar el panel. Con una sola página a la vista, las lecturas de R2 por hora no cambian (ADR-0027 §7).
- **Los informes semanales, las versiones**, que conservan su «Identificador», **y las tarjetas «Cómo llega una versión a shadow» y «Qué todavía no está»** no cambian, en el orden de hoy, después de las repeticiones.

### 6. El glosario

«Qué significa cada término» pasa a `/laboratorio/glosario/`, con sus tablas de hoy, que explican los términos de Laboratorio y de Motor. Junto al título de cada tarjeta de las dos secciones, un enlace «?», con texto para el lector de pantalla, lleva a su tabla. La página no muestra datos, así que en la web servida por la API no lleva la marca «Datos ficticios», como el acceso y el enlace de alta (`API_SCREENS_WITHOUT_DATA` en `apps/web/src/navigation.ts`); en `apps/web/out`, el escritorio, tiene las mismas tablas, con la marca, como todo él.

### 7. Seguridad y costo

- Las rutas nuevas tienen la sesión, la regla de cuenta y el rol de lectura de las que sustituyen. No hay credenciales, permisos ni datos nuevos, ni ninguna migración de PostgreSQL, que ADR-0028 §12 no admite antes del día 8: leen tablas que ya existen.
- Datos y las repeticiones leen solo PostgreSQL, como hoy, con consultas de 20 y de 10 filas y un conteo por secuencia o por búsqueda. El catálogo se pide menos, porque solo se pide abierto. El plan de Fase 2 (§11) no cambia.
- Los PR de código despliegan la API y la web en el VPS de producción. El propietario decidió fusionarlos sin esperar al día 8 de la mudanza (ADR-0028 §13), aunque un fallo de la web de más de 30 minutos sin arreglo durante esos 7 días lleva a presentarle la vuelta atrás (runbook de producción en el VPS, «Volver atrás»).

### 8. Secuencia de entrega

Cada PR, en su propia sesión, con su revisión semántica, y el concepto de interfaz en lo que cambia:

1. Esta ADR, con la decisión del propietario en las decisiones vigentes y en `PROJECT_STATUS.md`.
2. **Mercados** (§1), solo en `apps/web`, con el concepto de interfaz §11.
3. **La sección Motor y el glosario** (§4 y §6), solo en `apps/web`, con el concepto de interfaz §2, §3 y §16.
4. **La ventana flotante y el Laboratorio** (§3 y §5): la ventana, las búsquedas sin identificador y las repeticiones por búsqueda, con su ruta en `packages/contracts` y en `apps/api`, el OpenAPI, los contratos de dominio y el concepto de interfaz §16 y §17.
5. **Datos** (§2), con `/api/v3/` en `packages/contracts` y en `apps/api`, el OpenAPI, los contratos de dominio y el concepto de interfaz §14. Usa la ventana del PR 4.

Sus pruebas salen de esta ADR: las páginas, con la primera, la última, una después de la última, una secuencia o una búsqueda de 20 o de 10 justas y el orden a igual hora; el resumen de cada secuencia contra sus datasets; la búsqueda del catálogo con mayúsculas y tildes; la insignia de incidencias, con y sin ellas; las secciones con y sin la marca «Datos ficticios»; y el escritorio sin llamadas a la API. `apps/web` prueba sin DOM (`renderToStaticMarkup`), así que abrir y cerrar la ventana y las filas se prueban solo en sus pasos puros; el cableado queda sin prueba, como el de los ganchos de hoy (`PROJECT_STATUS.md`, «Quedan abiertos de las entregas hechas»).

## Consecuencias

- Datos abre con unas pocas filas de resumen en lugar de más de mil, y Laboratorio, sin el panel ni el glosario.
- Las repeticiones de cada búsqueda se ven todas, también las de las búsquedas viejas, que hoy se pierden tras las 500 más nuevas.
- El identificador y el detalle de las incidencias quedan a un clic, no en la tabla.
- El motor se mira en su sección; Laboratorio sigue leyendo su nota, sin mostrarla.

## Alternativas descartadas

- **Ocultar del todo las incidencias**, como pedía el propietario al principio. Rompe el principio 4 del concepto de interfaz, «Nada se oculta», y `F2-UI-001`. Eligió la recomendación del agente, la insignia en la fila y el detalle a un clic.
- **«Anterior» y «Siguiente» de 20 en 20**, la B, sin números. Las filas no se corren, pero no deja saltar a una página lejana. El propietario eligió las páginas con número, la A.
- **Paginar solo en la pantalla**, con la lista de 200 de hoy. La web seguiría pidiendo más de mil datasets al abrir Datos.
- **Agrupar en la web la lista de 500 repeticiones.** Las búsquedas viejas quedarían sin repeticiones.
- **Una página aparte por dataset, búsqueda o repetición.** Saca al propietario de su lista; la ventana flotante lo deja en su sitio.

## Condiciones de revisión

- Si saltar por número no basta para encontrar un día en las secuencias largas, como las historias, se revisa §2 con un filtro por fecha.
- Si la web se usa en dos pestañas a la vez y la medición de ADR-0027 §7 sube por la nota que pide Laboratorio, se revisa §5.

## Referencias verificadas

- El código citado, en `main` el 2026-12-17, después del PR #253: `DATA_DATASETS_LIMIT` y `LABORATORY_BACKTESTS_MAX` en `packages/contracts/src/api.ts`, `CATALOG_REFRESH_MS` en `apps/web/src/components/mercados/store.ts`, `CAPTURED_SYMBOLS` en `MercadosReal.tsx`, `LaboratorioReal.tsx`, `laboratorio/Motor.tsx`, `laboratorio/Ayuda.tsx`, `datos/DatasetsPublicados.tsx`, `NAV_ITEMS` y `API_SCREENS_WITHOUT_DATA` en `apps/web/src/navigation.ts`, y los lectores de `GET /api/v1/laboratorio/backtests` y `GET /api/v2/datos/datasets`, que solo están en `apps/web`.
- Las unas 300 repeticiones por búsqueda: ADR-0027 §6, «Las 5 finalistas», «Cómo la entrega» (precisión del PR 5b).
