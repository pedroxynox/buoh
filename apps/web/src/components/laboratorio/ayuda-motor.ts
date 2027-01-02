/**
 * La ayuda de una línea para cada término técnico del Laboratorio (ADR-0027 §1, punto 11; concepto
 * de interfaz §16): texto fijo, en español sencillo, sin promesas. Los nombres de las fases, los
 * controles, los filtros y los patrones salen de `textos-motor.ts`, y su ayuda va en un `Record` por
 * su código, así que uno nuevo no compila sin la suya.
 */
import { FILTER_NAMES, PATTERN_NAMES, PHASE_NAMES, ROLE_NAMES } from './textos-motor';

/** Un término con su ayuda, en una sola frase. */
export interface HelpTerm {
  readonly term: string;
  readonly help: string;
}

/**
 * Cada tema del glosario, con el ancla de su tabla en `/laboratorio/glosario/`, a la que enlaza el
 * «?» de cada tarjeta de Laboratorio y de Motor (ADR-0032 §6).
 */
export type HelpTopic =
  'motor' | 'busquedas' | 'fases' | 'controles' | 'filtros' | 'patrones' | 'datos' | 'estrategias';

/** Los términos de un tema, en el orden en que aparecen en la página. */
export interface HelpGroup {
  readonly id: HelpTopic;
  readonly title: string;
  readonly terms: readonly HelpTerm[];
}

const PHASE_HELP: Readonly<Record<keyof typeof PHASE_NAMES, string>> = {
  registration: 'La API comprueba los datos de la búsqueda y la registra antes de empezar.',
  data: 'El motor descarga los datasets de cada serie y comprueba sus huellas.',
  study:
    'Mide patrones de los datos del entrenamiento, como los de la hora del día; describe, no decide.',
  random: 'Prueba candidatas armadas al azar con las reglas de la especificación.',
  evolutionary: 'Cruza y cambia las mejores candidatas para probar otras parecidas.',
  optuna:
    'Afina los números de las mejores estructuras con Optuna, una biblioteca de optimización.',
  validation: 'Mide las finalistas una sola vez en la ventana de validación.',
  summary: 'Escribe las listas de candidatas y registra en la API el resumen de la búsqueda.',
  replay:
    'buoh vuelve a correr cada finalista con su propio evaluador para comprobar que da lo mismo que el motor.',
  confirmation:
    'En una búsqueda del oro en velas que puede congelar, el motor mide otra vez sus finalistas en ticks, y buoh repite en ticks las que pueden congelarse.',
};

const CONTROL_HELP: Readonly<Record<Exclude<keyof typeof ROLE_NAMES, 'market'>, string>> = {
  shuffled: 'Los retornos del mercado mezclados al azar: conservan su tamaño y borran su orden.',
  r_100:
    'En las búsquedas sobre ticks del oro, la misma búsqueda sobre R_100, un índice sintético de Deriv hecho al azar.',
};

const FILTER_HELP: Readonly<Record<keyof typeof FILTER_NAMES, string>> = {
  costs_and_latency:
    'La finalista tiene que seguir ganando en validación con costos un 50 % más altos, y también con 2 segundos de retraso.',
  deflated_sharpe:
    'La probabilidad de que el Sharpe de validación supere el que darían por azar todas las mediciones de su familia; tiene que llegar a 0,95.',
  min_sample: 'En validación, al menos 30 días con el mercado abierto y 30 operaciones.',
  neighbors:
    'Las versiones que cambian un solo parámetro de la finalista: al menos 2 de cada 3 tienen que ganar en validación.',
  subwindows: 'La validación partida en tres tramos: la finalista tiene que ganar en al menos dos.',
};

const PATTERN_HELP: Readonly<Record<keyof typeof PATTERN_NAMES, string>> = {
  autocorrelation: 'Si un movimiento del precio tiende a seguir o a deshacer el anterior.',
  cross_market: 'Si lo que hace un mercado acompaña a lo que hace otro.',
  day_of_week: 'Si el mercado se mueve distinto según el día de la semana UTC.',
  hour_of_day: 'Si el mercado se mueve distinto según la hora UTC.',
  volatility_regime: 'Si el mercado se comporta distinto en los tramos más o menos agitados.',
};

function fromNames<K extends string>(
  names: Readonly<Record<K, string>>,
  helps: Readonly<Record<K, string>>,
): HelpTerm[] {
  return (Object.keys(helps) as K[]).map((key) => ({ term: names[key], help: helps[key] }));
}

/** La ayuda de cada término, por temas. */
export const ENGINE_HELP: readonly HelpGroup[] = [
  {
    id: 'motor',
    title: 'El motor y su VPS',
    terms: [
      {
        term: 'Motor de investigación',
        help: 'El programa en Python que busca estrategias en su propio VPS; propone, nunca opera.',
      },
      {
        term: 'VPS',
        help: 'El servidor alquilado donde corre el motor, aparte del de producción.',
      },
      {
        term: 'Nota de cada minuto',
        help: 'Lo que el motor escribe cada minuto sobre lo que hace; esta página la vuelve a leer cada 30 segundos.',
      },
      {
        term: 'Estado de cada hora',
        help: 'El resumen que el motor escribe cada hora; la página lo muestra si es más nuevo que la última nota.',
      },
      {
        term: 'Proceso principal',
        help: 'La parte del motor que busca: avisa cada poco de que sigue vivo, o dice hasta cuándo puede tardar su aviso siguiente.',
      },
      {
        term: 'Agenda',
        help: 'Las búsquedas que el motor tiene previstas: la que corre, la siguiente y por qué espera cada una.',
      },
      {
        term: 'Punto de control',
        help: 'Lo que la búsqueda guarda en el disco para seguir donde iba si el motor se reinicia.',
      },
      {
        term: 'Actualizador',
        help: 'Instala en el VPS, entre búsquedas, cada versión del motor que fusionas con CI en verde; si rechaza un commit, se detiene.',
      },
      { term: 'Commit', help: 'Una versión del código guardada en GitHub, con su identificador.' },
      {
        term: 'CI',
        help: 'Las pruebas automáticas que GitHub corre sobre cada commit; «en verde» es que pasaron todas.',
      },
      {
        term: 'Memoria anónima',
        help: 'La memoria que el motor usa para trabajar, sin la copia de los archivos que el sistema guarda por su cuenta.',
      },
      {
        term: 'Tendencia',
        help: 'Cuánto subió o bajó la memoria o el disco desde la primera de sus muestras de cada hora, de las últimas 48.',
      },
    ],
  },
  {
    id: 'busquedas',
    title: 'Las búsquedas',
    terms: [
      {
        term: 'Búsqueda',
        help: 'Una tanda de candidatas que el motor prueba con reglas registradas antes de mirar ningún resultado.',
      },
      {
        term: 'Especificación',
        help: 'Lo que una búsqueda puede probar, registrado antes de empezar; cambiar cualquier cosa es otra búsqueda.',
      },
      { term: 'Candidata', help: 'Una estrategia que el motor prueba; casi todas se descartan.' },
      {
        term: 'Repetidas',
        help: 'Candidatas que salieron iguales a una ya probada y no se evaluaron otra vez.',
      },
      {
        term: 'Presupuesto',
        help: 'Cuántas candidatas puede probar como mucho cada serie de la búsqueda.',
      },
      {
        term: 'Ritmo',
        help: 'Las candidatas por hora, de media en las últimas 3 horas o desde la primera serie si empezó después; sin serie empezada, las de la última hora.',
      },
      {
        term: 'Pronóstico',
        help: 'Cuándo terminarían las candidatas al ritmo medio de las últimas horas: es una estimación, y no el final de la búsqueda.',
      },
      {
        term: 'Tope de 48 horas',
        help: 'Lo más que dura una búsqueda: al llegar, el motor la interrumpe y resume lo que llegó a evaluar.',
      },
      {
        term: 'Serie',
        help: 'Los datos sobre los que corre la búsqueda: la del mercado y la de cada control.',
      },
      {
        term: 'Entrenamiento',
        help: 'El tramo de datos en que el motor prueba las candidatas y elige las mejores.',
      },
      {
        term: 'Validación',
        help: 'Un tramo posterior al entrenamiento, en que el motor mide una sola vez sus finalistas y aplica sus filtros.',
      },
      {
        term: 'Finalista',
        help: 'Una de las mejores candidatas del entrenamiento, medida una vez en validación; no es una estrategia aprobada.',
      },
      {
        term: 'Las 5 finalistas con menor caída',
        help: 'Las finalistas cuya repetición sobre validación coincide con el motor y tiene al menos 30 operaciones, de la que menos cae a la que más.',
      },
      {
        term: 'Peor caída',
        help: 'La mayor bajada del capital de una repetición desde un máximo, en % del capital inicial.',
      },
      {
        term: 'No es evidencia',
        help: 'Cifras de la repetición en el VPS del motor: sirven para mirar, y la evidencia la da la réplica de buoh con la prueba fuera de muestra.',
      },
      {
        term: 'Interrumpida',
        help: 'Una búsqueda que llegó al tope de 48 horas sin terminar sus series.',
      },
      {
        term: 'Prueba fuera de muestra',
        help: 'Datos posteriores a la congelación, que el motor nunca ve: es lo que decide si hay evidencia.',
      },
      {
        term: 'Semilla',
        help: 'El número que fija el azar de la búsqueda, para poder repetirla igual.',
      },
      {
        term: 'Perfil de calidad',
        help: 'Las reglas que dicen qué datos valen para una búsqueda.',
      },
    ],
  },
  { id: 'fases', title: 'Las fases de una búsqueda', terms: fromNames(PHASE_NAMES, PHASE_HELP) },
  {
    id: 'controles',
    title: 'Los controles',
    terms: [
      {
        term: 'Control',
        help: 'La misma búsqueda sobre datos sin patrón: si ahí aprueba alguna candidata, es una mala señal.',
      },
      ...fromNames(ROLE_NAMES, CONTROL_HELP),
      {
        term: 'Los controles fallan',
        help: 'Cuando 4 o más de los últimos 20 controles de una versión del motor aprueban alguna candidata: entonces no se congela nada.',
      },
    ],
  },
  {
    id: 'filtros',
    title: 'Los filtros y la estadística',
    terms: [
      {
        term: 'Sharpe diario',
        help: 'La ganancia media de cada día dividida por cuánto varía de un día a otro; es la métrica principal.',
      },
      ...fromNames(FILTER_NAMES, FILTER_HELP),
      {
        term: 'Probabilidad de sobreajuste (PBO)',
        help: 'Cuán probable es que lo mejor del entrenamiento sea suerte: por encima del 50 %, la búsqueda no congela nada.',
      },
      {
        term: 'Familia',
        help: 'Las búsquedas del mismo mercado y de los mismos datos cuyas validaciones se solapan: sus mediciones cuentan juntas.',
      },
      {
        term: 'Búsqueda inconsistente',
        help: 'Una cuyas cifras la API no pudo repetir desde sus listas; mientras se solape, no se congela nada de su familia.',
      },
      {
        term: 'Paridad',
        help: 'Que la repetición con el evaluador de buoh dé las mismas decisiones que el motor; si no, esa versión no congela nada desde entonces.',
      },
      {
        term: 'Variante',
        help: 'La misma repetición con los costos ×1,5 o ×2, o con 0 o 2000 ms de latencia.',
      },
      {
        term: 'Latencia',
        help: 'El retraso supuesto entre una decisión y la apertura de su operación.',
      },
      {
        term: 'Réplica',
        help: 'La repetición de una candidata congelada que hace la propia API, con su evaluador: es la que cuenta como evidencia.',
      },
      {
        term: 'Revisión técnica',
        help: 'El paso en que la API repite una candidata congelada y vuelve a calcular sus filtros con su réplica.',
      },
      {
        term: 'Congelar',
        help: 'Fijar una finalista como versión de estrategia en borrador; desde esa hora cuenta su prueba fuera de muestra.',
      },
      {
        term: 'Propuesta',
        help: 'Una finalista que el motor congeló, o, en un informe 1.0.0, que propone congelar; solo las hay de los ticks de R_100 y del oro.',
      },
      {
        term: 'Prueba por apuestas',
        help: 'La prueba fuera de muestra: una riqueza que empieza en 1 y sigue cada operación; sin ventaja llega a 200 como mucho un 0,5 % de las veces.',
      },
      {
        term: 'Criterio de promoción',
        help: 'Lo que pide la prueba fuera de muestra para poder aprobar: 30 operaciones, la riqueza en 200, un resultado neto positivo y la caída bajo su tope.',
      },
      {
        term: 'No validada',
        help: 'Una versión sin muestra, costos, línea base o prueba fuera de muestra: su informe lo dice arriba, y solo se puede rechazar.',
      },
      {
        term: 'Línea base',
        help: 'Con qué se compara: no operar, que da 0, y las mismas operaciones con un precio sin tendencia, una aproximación.',
      },
      {
        term: 'Candidata de demostración',
        help: 'La mejor de una búsqueda en la que ninguna pasó los filtros, congelada solo para demostrar el motor shadow: no tiene ventaja demostrada.',
      },
      {
        term: 'Informe de evidencia',
        help: 'Lo que compone buoh al terminar la prueba fuera de muestra de una versión, con cada cifra y su contexto; con él, el propietario la aprueba o la rechaza.',
      },
    ],
  },
  {
    id: 'patrones',
    title: 'Los patrones del estudio',
    terms: [
      ...fromNames(PATTERN_NAMES, PATTERN_HELP),
      {
        term: 'Tramo',
        help: 'La hora, el día, el retardo o el régimen que mide cada fila de un patrón.',
      },
      { term: 'Muestra', help: 'Cuántos datos se usaron para medir el patrón.' },
    ],
  },
  {
    id: 'datos',
    title: 'Los datos',
    terms: [
      {
        term: 'Tick',
        help: 'Cada precio que envía Deriv; buoh captura en vivo los de R_100 y del oro y los guarda tal cual.',
      },
      {
        term: 'Velas de Deriv',
        help: 'El precio resumido por tramos de tiempo, como lo da Deriv; sirven para investigar, no para congelar.',
      },
      {
        term: 'Dataset',
        help: 'Un paquete de datos publicado, con la huella de cada objeto y su verificación.',
      },
      {
        term: 'Historia',
        help: 'Hasta un año de datos de antes de la captura en vivo, que buoh bajó de Deriv por partes: los ticks de R_100 y del oro y las velas.',
      },
      {
        term: 'Lotes',
        help: 'Los procesos que bajan de Deriv por partes la historia, las velas, las cotizaciones y los horarios; en Optuna, un lote es una tanda de pruebas.',
      },
      {
        term: 'Secuencia',
        help: 'Una cadena de datasets de la misma fuente, como la captura en vivo del oro.',
      },
      {
        term: 'Log',
        help: 'El registro de la captura del que se publican los datasets; va numerado y vence a los 30 días.',
      },
      {
        term: 'Verificación',
        help: 'buoh vuelve a leer cada dataset, comprueba sus huellas y lo recalcula desde los datos crudos.',
      },
      {
        term: 'Tramo verificado',
        help: 'Datasets seguidos que pasaron su verificación; una búsqueda solo usa lo que cae dentro.',
      },
      {
        term: 'Cotizaciones y horarios',
        help: 'Lo que cobraba Deriv y cuándo abría cada mercado: el motor los usa para los costos y para saber qué días hubo mercado.',
      },
      {
        term: 'Hash (SHA-256)',
        help: 'Una huella del contenido: si cambia un solo byte, cambia la huella.',
      },
      {
        term: 'UTC',
        help: 'La hora universal, sin horario de verano; todas las horas de esta página van en UTC.',
      },
    ],
  },
  {
    id: 'estrategias',
    title: 'Las estrategias',
    terms: [
      {
        term: 'Multiplicador',
        help: 'Un contrato de Deriv que multiplica lo que se mueve el precio, en el que se puede perder como mucho la apuesta.',
      },
      {
        term: 'Sube/baja',
        help: 'Un contrato de Deriv que gana si el precio, al vencer, queda arriba o abajo de la entrada.',
      },
      { term: 'Stop loss', help: 'La pérdida con la que una operación se cierra sola.' },
      { term: 'Take profit', help: 'La ganancia con la que una operación se cierra sola.' },
      {
        term: 'Caída máxima',
        help: 'La mayor bajada del capital desde un máximo; una estrategia se detiene al llegar a la suya, que es como mucho del 50 %.',
      },
      {
        term: 'Shadow',
        help: 'El modo en que una estrategia decide con datos en vivo sin enviar ninguna orden.',
      },
      {
        term: 'Media simple y media exponencial',
        help: 'El promedio de los últimos precios; la exponencial pesa más los recientes.',
      },
      {
        term: 'RSI',
        help: 'Un indicador de 0 a 100 que compara las subidas y las bajadas recientes del precio.',
      },
      { term: 'ATR', help: 'El tamaño medio de los movimientos recientes del precio.' },
      {
        term: 'Bandas de Bollinger',
        help: 'Una franja alrededor de la media, de unas desviaciones de ancho; el indicador dice dónde cae el precio dentro de ella.',
      },
      { term: 'Z-score', help: 'Cuántas desviaciones se aleja el precio de su media.' },
      {
        term: 'TPE y NSGA-II',
        help: 'Las dos formas en que Optuna elige qué probar: TPE con una métrica, y NSGA-II con varias a la vez.',
      },
    ],
  },
];
