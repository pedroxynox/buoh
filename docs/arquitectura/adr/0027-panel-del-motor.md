# ADR-0027: Panel del motor en la sección Laboratorio

- **Estado:** Aceptada
- **Fecha:** 2026-12-06
- **Ámbito:** Fase 2, después de los PR 7 de [ADR-0023](0023-motor-de-investigacion.md) y de [ADR-0024](0024-semantica-del-backtest.md): amplía la sección Laboratorio de F2.6b (`F2-RESEARCH-001`, en lo que la sección muestra del motor, `F2-UI-001` y `F2-CHART-001`) del [plan de Fase 2](../../plan/fase-2-laboratorio-y-bot-shadow.md), §8, punto 11. No crea directorios ni dependencias.
- **Decisores:** Propietario de buoh (un panel solo para mirar, con monitoreo en vivo, la opción B; los 11 puntos de §1; y hacerlo después de los PR 7, decididos el 2026-12-06; plan §12), a propuesta de la dirección técnica (lo demás).
- **Complementa:** [ADR-0023](0023-motor-de-investigacion.md) §7, §10, §12 y el PR 6 de §14, con la nota de cada minuto, dónde se guarda, cómo la lee la API y lo que cuesta; y el [concepto de interfaz](../../diseno/concepto-de-interfaz.md) §9 y §16, que cambian con los PR 2 y 3 (§9).

## Resumen para el propietario

- **Qué decide.** Cómo será el panel del motor en el Laboratorio: arriba, una frase con su salud; debajo, en qué fase va la búsqueda, cuánto le falta y si llega antes del tope de 48 horas, qué espera la agenda, cómo están la memoria y el disco del VPS, la velocidad a lo largo del tiempo, el historial de búsquedas, el informe semanal en frases, los datos que usa y una ayuda para cada término.
- **Casi en vivo.** El motor deja una nota cada minuto, en todas las fases, y la pantalla se actualiza sola cada 30 segundos mientras la miras, diciendo hace cuánto llegó la última. La sesión se sigue cerrando tras 1 hora sin que toques nada: las actualizaciones solas no la renuevan.
- **Solo mirar.** Ningún botón cambia el motor. Las búsquedas nuevas siguen llegando por un PR de la agenda, que fusionas tú.
- **Sin inteligencia artificial.** Las frases salen de reglas fijas, siempre iguales para lo mismo. Sin promesas de ganancia y sin alarmas que metan prisa: una búsqueda que no encuentra nada se cuenta igual que una que encuentra.
- **Costo.** Con lo medido en R2, casi seguro nada: las notas y las lecturas caben en los millones que ya se pagan. Si al medirlo R2 cobrara un millón más de operaciones (0,36 USD de las de clase B o 4,50 USD de las de clase A), te lo pregunto antes de seguir.
- **Riesgo.** No hay llaves, permisos ni entradas nuevas: el motor solo escribe más a menudo en su cajón de R2, y la API lee las notas con su llave de solo lectura. Lo que dice el panel lo dice el motor, y no es evidencia.
- **Qué apruebas al fusionarla.** Todo lo de arriba, las propuestas de la dirección técnica de cada sección y el orden de cuatro PR de §9, después de los PR 7 y antes del código de F2.8, que así empieza al menos cuatro PR más tarde.

## Contexto

El 2026-12-06, en la sesión de Kiro del PR #210, el agente le dio al propietario tres opciones: A, sin panel, y cada búsqueda nueva como un PR de la agenda, su recomendación; B, un panel solo para mirar, con monitoreo en vivo; y C, un panel que además lanza búsquedas desde la web, que pide cambiar ADR-0023 y el plan de Fase 2 y abre una entrada nueva del motor a la API. El propietario eligió la B ([decisiones vigentes](../../gobierno/decisiones-vigentes.md), «Panel del motor»), aceptó los 11 puntos que le propuso el agente y lo dejó para después de los PR 7.

Lo que hay hoy, en `main` después del PR #210:

- **El estado del motor** (`ResearchEngineStatus` 1.0.0) se escribe como mucho una vez por hora (`HOUR_MS` en `research/python/buoh_research/status.py`), y solo entre lotes y en las esperas: el 2026-12-06 pasaron casi 3 horas sin estado, de las 13:28:59 a las 16:20:32 UTC (descripción del PR #210). Dice la etapa y el papel de la serie en curso y las candidatas evaluadas, pero no el presupuesto, la hora en que empezó cada fase ni qué espera la agenda.
- **El pronóstico** hoy lo calcula el agente a mano: al ritmo medido el 2026-12-06, como mucho unas 5800 candidatas por hora, el presupuesto de la primera búsqueda pediría al menos unas 74 horas, más que su tope de 48 (descripción del PR #210).
- **La API** lista `estado/estados/` con un tope de 5000 objetos (`LABORATORY_LIST_MAX_OBJECTS` en `apps/api/src/research/laboratory.ts`). Con una nota por minuto y los 8 días que dura cada objeto de `estado/` (ADR-0023 §7), habría unas 11 500.
- **La web** pide el estado una vez, al abrir la página (`apps/web/src/components/LaboratorioReal.tsx`), y dice «Sin noticias desde» si el último tiene más de 2 horas (`ENGINE_STALE_MS`).

## Decisión

### 1. Qué muestra

Los 11 puntos que aceptó el propietario, con lo que fija la dirección técnica:

1. **La salud, en una frase, arriba** (§5).
2. **Las fases de la búsqueda como un camino**: registro, datos, estudio, azar, evolución, ajuste fino, validación, el control con datos mezclados y, en las búsquedas con ticks del oro, el control con R_100, y el resumen, con la repetición de las finalistas (ADR-0024). Cada control recorre las mismas etapas sobre su serie, en el orden del motor (`research/python/buoh_research/search.py`). El camino marca la fase actual y la hora en que empezó cada una.
3. **El avance y el pronóstico**: las candidatas evaluadas de su presupuesto, el ritmo por hora y si llega antes del tope de 48 horas (§4).
4. **Casi en vivo**: la nota de cada minuto (§2) y la pantalla que se actualiza sola (§6).
5. **La cola de la agenda**: qué entrada corre, cuál sigue y por qué espera cada una.
6. **El VPS**: la memoria y el disco, con su tope y su tendencia, y la versión que corre.
7. **Un gráfico de la velocidad** a lo largo del tiempo.
8. **El historial de búsquedas** con su resultado en palabras, también las que no encuentran nada.
9. **El informe semanal explicado en frases.**
10. **Los datos que usa**, por ejemplo, hasta dónde está verificada la historia de cada mercado.
11. **Una ayuda de una línea** para cada término técnico.

### 2. La nota de cada minuto

- **Qué es.** Una versión nueva de `ResearchEngineStatus`, la nota, que el motor escribe cada minuto. Suma lo que piden los puntos 2, 3, 5, 6 y 7: la fase actual de cada serie y la hora en que empezó cada fase, el presupuesto de la búsqueda, cada entrada de la agenda con su estado (corriendo, siguiente o esperando) y su motivo por código, y las muestras de cada hora de las últimas 48 de la velocidad, la memoria anónima y el disco. Sus errores son los de la última hora, con su cuenta y su última vez, no solo los del último minuto: hoy el motor vacía la lista cada vez que escribe el estado (`status.py`). El PR 1 fija los nombres y si la versión es menor o mayor, con la regla de los [contratos de dominio](../contratos-de-dominio.md), «Versionado y compatibilidad».
- **Cada minuto, en todas las fases.** También en medio de un lote y mientras el proceso principal lee los datos, hace el estudio o compila, que hoy no esperan a nadie (`cycle.py` y `search.py`). El PR 1 elige cómo, sin un hilo, que no convive con `fork` (`status.py`): por ejemplo, un proceso pequeño que solo escribe la nota con lo que le pasa el principal. La nota lleva también la hora del último aviso del proceso principal, para que un proceso que escribe notas no esconda uno principal colgado. Si un tramo del proceso principal no puede avisar cada minuto, el PR 1 lo dice, y su último aviso anuncia hasta cuándo puede tardar el siguiente, para que la regla 2 de §5 no diga «Sin noticias» con el motor sano. Las muestras de cada hora van con el registro del ciclo que el motor ya guarda en el disco, así que sobreviven a un reinicio (en su carpeta, no dentro de él: precisión del PR 1b, debajo). El PR 1 mide lo que la nota le quita a la velocidad de la búsqueda.
- **Lo que no lleva.** Lo mismo que el estado de hoy: campos de una lista cerrada y códigos, nunca un mensaje de la API, una variable del entorno, una dirección ni una credencial. El motor la valida con su contrato antes de escribirla, como el estado (ADR-0023 §14, PR 4d3b).
- **Lo que no cambia.** El estado de cada hora sigue en la 1.0.0, en `estado/estados/`, como hoy, para el agente, para la web hasta el PR 2 y para la API cuando es más nuevo que las notas (§6). Los puntos de control, el registro del ciclo, los diagnósticos y los informes semanales siguen como fija ADR-0023. Como el registro del ciclo, los puntos de control y el diagnóstico del runbook buscan entre los objetos más nuevos de todo `estado/`, el PR 1 hace que listen solo la raíz de `estado/`, con un delimitador, para que las notas no entren en sus búsquedas.
- **Cómo la escribe** (precisión del PR 1b). Un proceso aparte, `python -m buoh_research.note`, que arranca `buoh_research.start` junto al ciclo y no importa el motor (Numba, NumPy ni Optuna): en el sandbox, unos 42 MiB de memoria anónima, que cuentan en el tope del servicio. El proceso principal le deja lo que sabe en `<state_dir>/notas/`: el parte, entre lotes, en las esperas, al empezar cada fase y entre las entradas de la agenda, y el aviso, también desde los procesos de la búsqueda antes de medir cada candidata o las decisiones de cada finalista. Solo lee la credencial `r2-motor-investigacion`. Los tramos que no pueden avisar cada minuto son medir una candidata, que puede armar su grupo con un año de datos y, la primera vez, compilar el bucle; las decisiones de una finalista; leer los datos; estudiar el mercado; y escribir las listas y el resumen: su aviso anuncia 1 hora. Antes de dormir, anuncia lo que duerme más 5 minutos. Lo evaluado de cada serie solo cambia al terminar cada lote, que en producción duró horas. Las muestras de cada hora las toma el proceso de las notas y las guarda en `<state_dir>/notas/muestras.json`, junto al registro del ciclo y no dentro de él: el proceso principal solo escribe el registro entre lotes, así que una muestra sale a su hora también en medio de un lote, y sobrevive igual a un reinicio. Tras un reinicio, la búsqueda que sigue con la misma hora de inicio conserva las fases del parte anterior, con sus horas, y la agenda es la del parte anterior, con la entrada que corría o seguía otra vez esperando su turno. La de la búsqueda que se sigue sale `running` y, al terminar, hecha o esperando con su motivo, hasta que la primera vuelta, después de seguir las búsquedas en curso, vuelve a calcular cada entrada. En local, con 4 procesos, la búsqueda con el aviso probó entre un 1,2 % menos y un 0,7 % más de candidatas por hora que sin él: lo que la nota le quita no se distingue del ruido de la medición (descripción del PR 1b).

### 3. Dónde se guarda

- En `estado/notas/<hora UTC>/<sha256>`, por ejemplo `estado/notas/2026-12-20T14/…`, con su SHA-256 por nombre y `If-None-Match: *`, como todo el bucket (ADR-0023 §7). La carpeta de cada hora deja a la API listar como mucho unas 60 notas.
- Dentro de `estado/`, con sus reglas de siempre: 7 días de bloqueo y borrado a los 8. El propietario no crea reglas nuevas en Cloudflare.
- Con unos 1440 objetos al día, en 8 días el prefijo guarda unos 11 500, de unos pocos KB cada uno (estimación): menos de 100 MB, que no cambian lo que cuesta guardar.
- El PR 1 actualiza el [runbook del motor](../../operacion/runbook-motor-de-investigacion.md), «El diagnóstico», con la lectura de las notas y del diagnóstico.

### 4. El pronóstico

Sale de reglas fijas, con lo que trae la nota:

- **El presupuesto** de cada serie es el de su especificación: las candidatas al azar, más las generaciones por la población de la evolución, más las estructuras por los intentos de Optuna (`spec.methods`). El de la primera búsqueda son 214 000 por serie y 428 000 con su control (descripción del PR #210). Como el motor no evalúa dos veces la misma candidata, es un techo.
- **El final estimado** es lo que falta de candidatas, al ritmo de la última hora. La validación, la PBO y el resumen tardan además, así que es el final de las candidatas, no el de la búsqueda. Se compara con el tope, la hora de empezar más 48 horas (`MAX_SEARCH_MS`).
- **Lo que dice.** «A este ritmo, las candidatas terminarían hacia las …», o «A este ritmo no llega: el tope es a las …, y la búsqueda quedará interrumpida, con su resumen». Sin ritmo medido, todavía no da final. Siempre se presenta como una estimación.
- **Lo que falta** (precisión del PR 3a). El final cuenta desde la hora de la nota y solo lo que falta de las series que todavía evalúan candidatas: una serie deja de evaluar al empezar su validación, una fase de una serie posterior o el resumen, y lo que no llegó a evaluar de su presupuesto, que es un techo, ya no falta. Sin nada que falte, dice que ya no le quedan candidatas por evaluar y que el pronóstico no cubre lo que queda de la búsqueda. Si el resumen empezó pasado el tope, dice que el motor resume lo que llegó a evaluar, interrumpida si no había terminado sus series, y que el resultado lo dice el resumen: la nota no lleva el resultado, y el motor también resume completa, pasado el tope, una búsqueda que ya tenía sus series terminadas (ADR-0023 §14, precisión del PR 4d3a). Un final en el tope exacto llega. Las horas se escriben con su fecha: «hacia el 24 nov 2026, 19:26:32 UTC» (`apps/web/src/components/laboratorio/salud-motor.ts`).

### 5. La salud en una frase

La primera regla que se cumple decide la frase, con su motivo debajo:

1. No hay nota, o la última no vale: «No puedo leer el estado del motor», y por qué.
2. La última nota tiene más de 5 minutos, o el último aviso del proceso principal tiene más de 5 minutos o, si anunció un plazo más largo (§2), más de ese plazo: «Sin noticias desde hace …». A partir de 2 horas suma que el agente puede pedirte el diagnóstico (runbook del motor, «El diagnóstico»).
3. El actualizador rechazó un commit (`rejected`): «El actualizador está detenido: hace falta volver a correr `preparar.sh` con el commit que revises con el agente» (runbook del motor, «Parar y volver a arrancar»).
4. Un error se repitió en la última hora: «Con problemas», con el error en palabras.
5. Hay una búsqueda en curso: «Sano y buscando», con su fase y su avance.
6. No hay búsqueda: «Esperando», con el motivo de la primera entrada de la agenda, por ejemplo, que la historia todavía no está verificada.

Si lo más nuevo que entrega la API es un estado de cada hora (§6), valen las reglas de hoy: «En marcha» hasta 2 horas (`ENGINE_STALE_MS`), y si no, «Sin noticias desde» su hora. Los umbrales los fija la dirección técnica: 5 minutos son unas cinco notas sin llegar, y 2 horas es el umbral de hoy.

Precisión del PR 3a. Cinco minutos justos todavía dan noticias, y un plazo anunciado también hasta su hora justa; «sin noticias desde hace …» cuenta desde la nota o desde el último aviso del proceso principal si es él quien calla; con la nota callada, el proceso principal se juzga a los 5 minutos de la nota, el último instante en que ella daba noticias, porque de después no se sabe nada, y así la frase no salta hacia atrás cuando la nota calla; su motivo dice entonces solo lo que trae la nota: la hora de su último aviso y el plazo que anunció. Desde 2 horas justas suma el diagnóstico. «Se repitió» en la regla 4 es un error con 2 veces o más en la última hora: una sola vez sale en la lista de errores, no en la frase. La «primera entrada» de la regla 6 es la primera de la agenda que no está hecha; si todas lo están, o la agenda está vacía, la frase lo dice. Con un estado de cada hora, un commit rechazado sigue con su aviso aparte, como antes, y con la nota también si la frase la decide una regla anterior a la 3. Las reglas son funciones puras de la respuesta de la API (`salud-motor.ts`), con la hora de la API frente a las del motor; la hora del navegador solo cuenta hace cuánto llegó la respuesta.

### 6. La API y la pantalla

- **La API** (PR 2) sigue en `GET /api/v1/laboratorio/motor`, con sesión y la misma regla de cuenta (ADR-0023 §14, PR 6a). Lista las carpetas de las horas con un delimitador y, después, la última hora; dentro de ella decide la hora de R2, como en el PR 6a, y lee solo la nota más nueva, con el techo de 1 MiB, y la valida con su contrato y su hash. Una carpeta con una hora posterior a la de la API más 5 minutos no cuenta y se señala, para que un reloj desajustado o una nota falsa no fijen el panel durante los 8 días que dura. Si no hay notas, o la más nueva tiene más de 5 minutos, mira también el estado de cada hora y muestra el más nuevo de los dos, para que unas notas viejas, por ejemplo tras volver a una versión anterior del motor, no tapen un estado reciente. El PR 2 cambia también el lector de la web, que hasta el PR 3 muestra de la nota lo mismo que hoy del estado. Guarda la última respuesta 20 segundos en memoria, para que dos pestañas no dupliquen lecturas. Para el punto 10 usa lo que la API ya lee de `buoh_datasets` para la sección Datos ([ADR-0020](0020-datasets-vivos.md) §10), sin R2. El historial, las búsquedas y los informes siguen en sus rutas de hoy.
- **Cómo la entrega** (precisión del PR 2a). La respuesta lleva la nota, con la carpeta de su hora, o el estado de cada hora, con su fuente (`source`), y `future_notes` señala la carpeta futura ([contratos de dominio](../contratos-de-dominio.md), «Mensajes de la API»). La API compara la nota y el estado por la hora en que los guardó R2, antes de leerlos, y con la misma hora se queda con la nota: así lee un solo objeto, con como mucho tres listados, como cuenta §7. Una carpeta que no se llama por una hora UTC que existe no cuenta, como un objeto que no se llama por un SHA-256, y si la carpeta más nueva no tiene ninguna nota con ese nombre, la API la trata como sin notas. Como solo cuenta la carpeta más nueva, una de la hora siguiente con una nota vieja, de un reloj adelantado o una nota falsa, tapa las notas recientes de la hora en curso durante sus 5 minutos de margen, y en ellos `future_notes` no la señala: la API entrega entonces el estado de cada hora, o esa nota vieja, que la web muestra con su hora, y no fija el panel. La lectura de R2 que se guarda 20 segundos no depende de la cuenta, así que la comparten las sesiones que ven el motor, también mientras no termina; una que falla no se guarda, y `read_at_utc` es la hora en que empezó. S3 lista las carpetas con `ListObjectsV2` y el delimitador `/` (`S3ObjectStore.listFolders` en `apps/market-data-worker`).
- **Los datos del punto 10** (precisión del PR 2b). La respuesta lleva también `datasets`: de cada secuencia que puede usar una búsqueda, cuántos datasets tiene publicados, el primer y el último instante de sus datos y sus tramos verificados en los dos modos y seguidos, los mismos con que la API decide `datasets_not_covered` y el motor compone sus series ([contratos de dominio](../contratos-de-dominio.md), «Mensajes de la API»). Así la pantalla puede decir hasta qué día está verificada la historia de R_100 de su año, y también si un dataset sin verificar, que falló o espera su verificación, o un log que falta la cortan en dos; `datasets` no dice cuál de los dos la corta. Las velas de los siete mercados van en las mismas secuencias, así que su historia está verificada hasta el mismo día para los siete. La API los lee de `buoh_datasets` con `buoh_api_lectura` y la consulta de la lista de datasets del motor (ADR-0023 §4), no con la de Datos, que solo trae los 200 datasets más nuevos de cada secuencia. Guarda esa lectura 5 minutos, aparte de la de R2 y también si falla, porque `buoh-operaciones` corre cada 5 minutos ([ADR-0018](0018-sistema-de-datos-en-produccion.md) §11) y verifica una publicación por ejecución (ADR-0020 §8): con la página a la vista 8 horas al día, son como mucho unas 96 consultas al día. Si la lectura falla, `datasets` es `null` y la nota se entrega igual.
- **La pantalla** (PR 3 y PR 4) pide la nota cada 30 segundos solo con la página a la vista, como Mercados (`document.visibilityState`), y cuenta cada segundo, sin pedir nada, hace cuánto llegó. Las búsquedas y los informes se vuelven a pedir al abrir la página y cuando cambia la búsqueda en curso. Las peticiones automáticas no renuevan la sesión ([ADR-0019](0019-api-cuentas-y-auditoria.md) §2): con la página abierta sin tocarla, la sesión se cierra a la hora, y el panel lo dice y deja de pedir.
- **El gráfico de la velocidad** usa los componentes SVG de `apps/web` (`Charts.tsx`), con sus unidades y su alternativa en texto, que el PR 3 fija en el concepto de interfaz §9 (`F2-CHART-001`).
- **El tono.** Las frases y la ayuda son texto fijo de `apps/web`, en español sencillo, y la salud se dice con palabras, no solo con colores. Sin sonidos, parpadeos ni cuentas atrás, sin promesas de ganancia y sin ocultar un resultado negativo (`AGENTS.md`, «Invariantes no negociables»).

### 7. Seguridad y costo

- **Seguridad.** Ningún botón ni ruta nueva escribe, y no hay credenciales ni entradas nuevas: la API lee con `api-investigacion`, de solo lectura (ADR-0023 §7). Quien controle el VPS podría escribir notas falsas, como hoy estados falsos (runbook del motor, «Tras una sospecha sobre el token `motor-investigacion`»): el panel dice lo que dice el motor, y nada de lo que muestra cuenta como evidencia (plan §4, punto 7).
- **Escrituras.** Unas 44 000 notas al mes, además de los unos 730 estados de cada hora. La cuenta de R2 hace unos 3,5 millones de operaciones de clase A al mes, y R2 cobra 3 millones ([evidencia de F2.5b](../../operacion/evidencia-mercados-f2-5b.md), «El costo»): la clase A sigue por debajo de los 4 millones.
- **Lecturas.** Con la página a la vista 8 horas al día, unas 29 000 actualizaciones al mes, cada una con dos listados, que son de clase A (tres si la nota más nueva tiene más de 5 minutos), y como mucho una lectura de clase B (estimación): unas 58 000 de clase A y 29 000 de clase B.
- **Las lecturas, contadas otra vez** (precisión del PR 2a). La API lee cada objeto con `HeadObject` y `GetObject` (`S3ObjectStore.get`), dos operaciones de clase B, así que son unas 58 000 de clase B al mes, no 29 000, y la clase B pasa al millón siguiente si estaba a menos de unas 58 000 de él. Sigue siendo 0,36 USD como mucho, y la medición del PR 4 las cuenta así.
- **Los datos del punto 10** (precisión del PR 2b). No leen R2, así que no suman operaciones: son una consulta a PostgreSQL cada 5 minutos como mucho (§6), que no se cobra por consulta.
- **Total.** Con lo medido, la clase A no llega al millón siguiente. La clase B, que la cuenta paga por millones enteros (de 1,44 a 1,80 USD al mes, decisiones vigentes, «Lecturas de R2 por encima de lo estimado»), solo pasa al siguiente si estaba a menos de unas 29 000 lecturas de él: 0,36 USD más. Lo más probable es 0 USD. Si una medición muestra un millón más de cualquiera de las dos, 4,50 USD de clase A o 0,36 de clase B, el agente se lo pregunta al propietario antes de seguir (plan §4, punto 8). El agente lo mide después del PR 3, con una semana de la página en uso, en la descripción del PR 4.

### 8. Pruebas

- **El motor** (PR 1): que escribe la nota cada minuto también en medio de un lote y mientras lee los datos, con el reloj inyectado; que el proceso principal avisa cada minuto o anuncia su plazo; que los errores de la nota son los de la última hora; que las notas no entran en la búsqueda del registro del ciclo ni de los puntos de control; que cada nota valida con su contrato, con las fases en su orden; y el presupuesto de vectores de especificaciones conocidas.
- **La API** (PR 2): cuántas peticiones hace a R2 por respuesta, con un almacenamiento falso; la nota más nueva entre dos horas; una carpeta con una hora futura; una nota vieja y un estado de cada hora más nuevo; una nota que no vale; y la caché de 20 segundos.
- **La web** (PR 2 a PR 4): el lector de la respuesta nueva desde el PR 2; cada regla de §4 y §5 con sus bordes, como 5 minutos justos, el plazo que anunció el proceso principal, un estado de cada hora más nuevo que las notas o el tope de 48 horas exacto, con vectores escritos desde esta ADR; que la actualización se para con la página oculta; y los textos de cada estado del concepto de interfaz §5. `apps/web` prueba sin DOM, así que la pausa y el cálculo de las frases van en funciones puras.

### 9. Secuencia de entrega

Después de los PR 7 de ADR-0023 y de ADR-0024, y antes del primer PR de código de F2.8:

1. **El motor escribe la nota cada minuto**, con la fase, el pronóstico y la cola de la agenda (§2 y §3), con su contrato en `packages/contracts`, los contratos de dominio y el runbook del motor.
2. **La API la entrega** (§6), con los datos que usa el punto 10 y el lector de la web, que todavía muestra lo de hoy, y el concepto de interfaz §16 en lo que cambia ese lector. Se partió en dos: el 2a, la nota en la API y el lector de la web, y el 2b, los datos del punto 10.
3. **La pantalla con la salud y el monitoreo**: los puntos 1 a 7 y el 10, y el concepto de interfaz §9 y §16. Se partió en dos: el 3a, la salud con las reglas de §5, el camino de las fases, el avance con el pronóstico de §4, la cola de la agenda y la pantalla que se actualiza sola (puntos 1 a 5), con el concepto de interfaz §16; y el 3b, la memoria y el disco del VPS con su tendencia, el gráfico de la velocidad y los datos que usa (puntos 6, 7 y 10), con el concepto de interfaz §9.
4. **El historial, el informe explicado y la ayuda**: los puntos 8, 9 y 11, con la medición del costo (§7).

Un PR que crece se parte, como los demás (3a y 3b). Cada uno lleva su revisión semántica, y el PR 1 llega al VPS como cualquier versión del motor (ADR-0023 §9), entre búsquedas.

## Consecuencias

- El propietario ve qué hace el motor sin pedírselo al agente, y el agente lee lo mismo con su token.
- El motor escribe 60 notas por hora además del estado de cada hora, que siguen siendo pocas para R2.
- El panel no cambia ninguna búsqueda: cambiar lo que busca el motor sigue siendo un PR de la agenda.
- Hasta el PR 3, la web muestra lo mismo que hoy: del estado de cada hora hasta el PR 2, y desde el PR 2, de la nota, o del estado de cada hora cuando es más nuevo.

## Alternativas descartadas

- **Sin panel (la A).** Era la recomendación del agente, porque el propietario podía preguntarle; el propietario prefirió verlo él.
- **Un panel que lanza búsquedas (la C).** Pide cambiar ADR-0023 y el plan de Fase 2 y abre una entrada nueva del motor a la API.
- **Una sola nota que se reescribe.** No cabe en el bloqueo de `buoh-investigacion`, que impide reescribir lo escrito (`F2-SEARCH-001`).
- **Notas en `estado/estados/`.** Con 11 500 objetos, la API tendría que listar unas 12 páginas de 1000 en cada actualización y pasaría su tope de 5000.
- **Frases con inteligencia artificial.** La inteligencia artificial va después de la puerta de salida (plan §12), y una regla fija dice siempre lo mismo para lo mismo, así que se puede probar.
- **Actualizar cada 5 segundos.** El motor escribe cada minuto, así que pedir más a menudo solo cuesta lecturas.

## Condiciones de revisión

- Si la medición del PR 4 pasa al millón siguiente de R2 (§7).
- Si la nota le quita a la búsqueda una parte de su velocidad que el PR 1 no pueda aceptar.
- Si el propietario quiere que el panel lance o detenga búsquedas: es la C, con otra ADR.
