/**
 * El motor de investigación en palabras (ADR-0023 §6, §9 y §10; concepto de interfaz §16): los
 * nombres de sus etapas, sus series, sus errores, sus filtros, sus controles y sus patrones, y la
 * especificación de una búsqueda escrita tal cual, sin interpretarla. Nada de esto dice si una
 * candidata es buena: lo que calcula el motor no es evidencia hasta que lo repite buoh (plan de
 * Fase 2, §4, punto 7).
 */
import type { LaboratoryEngine, LaboratoryReport, LaboratorySearch } from '@buoh/contracts';
import { formatUtc } from '@buoh/prototype-data';
import { decimalText, durationText, spanishList, SYMBOL_NAMES, timeframeText } from './reglas';

type Latest = NonNullable<LaboratoryEngine['latest']>;
type Status = NonNullable<Extract<Latest, { source: 'status' }>['status']>;
type Note = NonNullable<Extract<Latest, { source: 'note' }>['note']>;
type Spec = LaboratorySearch['spec'];
type Grammar = Spec['grammar'];
type Summary = NonNullable<LaboratorySearch['summary']>['summary'];
type SummarySeries = Summary['series'][number];
type Report = NonNullable<LaboratoryReport['report']>;

/**
 * Cuánto puede pasar sin un estado de cada hora nuevo antes de decir «sin noticias»: el motor
 * escribe uno cada hora (ADR-0023 §10), así que dos horas dejan pasar uno que llegue tarde sin dar
 * la alarma. Vale cuando lo más nuevo es un estado; la nota tiene sus reglas de 5 minutos
 * (ADR-0027 §5; `salud-motor.ts`).
 */
export const ENGINE_STALE_MS = 2 * 3_600_000;

/**
 * Las cifras que la tarjeta del motor muestra igual de la nota de cada minuto y del estado de cada
 * hora: la búsqueda en curso, con su fase o su etapa, su serie si la tiene y sus candidatas
 * evaluadas, y lo demás como lo trae el documento. Lo que solo trae la nota, como el camino de las
 * fases, el presupuesto y la agenda, sale de `salud-motor.ts`.
 */
export interface EngineView {
  readonly source: 'note' | 'status';
  readonly written_at_utc: string;
  readonly engine_version: string;
  readonly search: {
    readonly search_id: string;
    readonly started_at_utc: string;
    readonly step: string;
    readonly role: SummarySeries['role'] | null;
    readonly candidates_evaluated: number;
  } | null;
  readonly candidates_per_hour: number;
  readonly last_checkpoint_utc: string | null;
  readonly last_update: Status['last_update'];
  readonly disk: Status['disk'];
  readonly memory: Status['memory'];
  readonly excluded_datasets: Status['excluded_datasets'];
  readonly errors: Status['errors'];
}

/**
 * La vista de una nota o de un estado. De la nota, la fase actual es la última que empezó, con su
 * serie, y las candidatas evaluadas son las de esa serie o, en una fase de toda la búsqueda, las de
 * todas sus series.
 */
export function engineView(document: Note | Status): EngineView {
  const common = {
    written_at_utc: document.written_at_utc,
    engine_version: document.engine_version,
    candidates_per_hour: document.candidates_per_hour,
    last_checkpoint_utc: document.last_checkpoint_utc,
    last_update: document.last_update,
    disk: document.disk,
    memory: document.memory,
    excluded_datasets: document.excluded_datasets,
    errors: document.errors,
  };
  if (document.schema_version === '1.0.0') {
    const { search } = document;
    return {
      source: 'status',
      ...common,
      search:
        search === null
          ? null
          : {
              search_id: search.search_id,
              started_at_utc: search.started_at_utc,
              step: STAGE_NAMES[search.stage],
              role: search.role,
              candidates_evaluated: search.candidates_evaluated,
            },
    };
  }
  const { search } = document;
  const current = search?.phases.at(-1);
  return {
    source: 'note',
    ...common,
    search:
      search === null || current === undefined
        ? null
        : {
            search_id: search.search_id,
            started_at_utc: search.started_at_utc,
            step: PHASE_NAMES[current.phase],
            role: current.role,
            candidates_evaluated: search.series
              .filter((item) => current.role === null || item.role === current.role)
              .reduce((total, item) => total + item.candidates_evaluated, 0),
          },
  };
}

/** Si un estado de cada hora da noticias: no tiene más de `ENGINE_STALE_MS` en la lectura. */
export function engineIsFresh(view: EngineView, readAtUtc: string): boolean {
  return Date.parse(readAtUtc) - Date.parse(view.written_at_utc) <= ENGINE_STALE_MS;
}

/** El principio de un identificador `sha256:`, como en Datos. */
export const shortId = (id: string) => `${id.slice(0, 19)}…`;

/** El principio de un SHA-256 sin prefijo, el nombre de un objeto del bucket. */
export const shortHex = (hex: string) => `${hex.slice(0, 12)}…`;

export function dataText(data: Spec['market']['data']): string {
  return data === 'ticks' ? 'ticks de buoh' : 'velas de Deriv';
}

/** El mercado de una búsqueda: su nombre y sus datos. */
export function marketText(market: {
  readonly symbol: Spec['market']['symbol'];
  readonly data: Spec['market']['data'];
}): string {
  return `${SYMBOL_NAMES[market.symbol]} · ${dataText(market.data)}`;
}

/** Un intervalo `[from, to)` con sus dos horas UTC. */
export function intervalText(interval: { readonly from_utc: string; readonly to_utc: string }) {
  return `del ${formatUtc(interval.from_utc)} al ${formatUtc(interval.to_utc)}`;
}

/** Bytes en GB o MB decimales, con un decimal y coma: el disco, como lo da el VPS. */
export function bytesText(bytes: number): string {
  const [value, unit] = bytes >= 1e9 ? [bytes / 1e9, 'GB'] : [bytes / 1e6, 'MB'];
  return `${value.toFixed(1).replace('.', ',')} ${unit}`;
}

/** Bytes en GiB o MiB, con un decimal y coma: la memoria, como su tope (ADR-0023 §11). */
export function binaryBytesText(bytes: number): string {
  const [value, unit] = bytes >= 2 ** 30 ? [bytes / 2 ** 30, 'GiB'] : [bytes / 2 ** 20, 'MiB'];
  return `${value.toFixed(1).replace('.', ',')} ${unit}`;
}

/** Una fracción de 6 decimales como porcentaje con coma: `0.123456` es «12,3456 %». */
export function percentText(fraction: string): string {
  const micros = Number(fraction.replace('.', ''));
  const percent = (micros / 10_000).toFixed(4).replace(/\.?0+$/u, '');
  return `${percent.replace('.', ',')} %`;
}

export const STAGE_NAMES: Readonly<Record<NonNullable<Status['search']>['stage'], string>> = {
  study: 'Estudio de patrones',
  random: 'Búsqueda al azar',
  evolutionary: 'Búsqueda evolutiva',
  optuna: 'Optuna',
  validation: 'Medición en validación',
  summary: 'Resumen',
};

/**
 * Las fases de la nota (ADR-0027 §1, punto 2): las etapas del estado, más cuatro, con la
 * confirmación en ticks de ADR-0033 §8.
 */
export const PHASE_NAMES: Readonly<
  Record<NonNullable<Note['search']>['phases'][number]['phase'], string>
> = {
  registration: 'Registro',
  data: 'Lectura de los datos',
  ...STAGE_NAMES,
  replay: 'Repetición de las finalistas',
  confirmation: 'Confirmación en ticks',
};

export const ROLE_NAMES: Readonly<Record<SummarySeries['role'], string>> = {
  market: 'Mercado',
  shuffled: 'Control: serie barajada',
  r_100: 'Control: R_100',
};

export const UPDATE_RESULT_NAMES: Readonly<
  Record<NonNullable<Status['last_update']>['result'], string>
> = {
  installed: 'Instaló una versión',
  unchanged: 'Sin cambios',
  rejected: 'Rechazó un commit',
  failed: 'Falló',
};

export const UPDATE_CODE_NAMES: Readonly<
  Record<NonNullable<NonNullable<Status['last_update']>['code']>, string>
> = {
  build_failed: 'no pudo armar la versión',
  checks_not_passed: 'el commit no pasó CI',
  github_unavailable: 'GitHub no respondió',
  not_first_parent_descendant: 'el commit no es de la historia de main',
  not_merged_by_owner: 'el commit no lo fusionó el propietario',
  tests_failed: 'las pruebas de la versión fallaron',
};

export const ENGINE_ERROR_NAMES: Readonly<Record<Status['errors'][number]['code'], string>> = {
  api_rejected: 'La API rechazó una petición del motor',
  api_unavailable: 'La API no respondió',
  checkpoint_failed: 'No pudo guardar un punto de control',
  dataset_excluded: 'Dejó fuera un dataset',
  internal: 'Error interno del motor',
  out_of_memory: 'Se quedó sin memoria',
  storage_rejected: 'El almacenamiento rechazó una operación',
  storage_unavailable: 'El almacenamiento no respondió',
};

export const EXCLUSION_NAMES: Readonly<
  Record<Status['excluded_datasets'][number]['code'], string>
> = {
  manifest_hash_mismatch: 'el hash del manifiesto no coincide',
  object_hash_mismatch: 'el hash de un objeto no coincide',
  object_missing: 'falta un objeto',
  object_too_large: 'un objeto pasa de su tope',
  record_invalid: 'su registro no es válido',
};

export const FILTER_NAMES: Readonly<Record<SummarySeries['filters'][number]['filter'], string>> = {
  costs_and_latency: 'Costos ×1,5 y latencia de 2000 ms',
  deflated_sharpe: 'Sharpe deflactado',
  min_sample: 'Muestra mínima',
  neighbors: 'Vecinas',
  subwindows: 'Subventanas',
};

/**
 * En un control, aprobar alguna candidata sobre datos sin patrón es una mala señal, pero uno solo no
 * basta: por azar pasa alrededor de un 5 % de las veces, y los controles fallan cuando 4 o más de los
 * últimos 20 de la versión aprueban alguna (ADR-0025 §4, «Controles negativos»).
 */
export const CONTROL_RESULT_NAMES: Readonly<Record<NonNullable<SummarySeries['control']>, string>> =
  {
    approved: 'Aprobó alguna sobre datos sin patrón',
    not_approved: 'No aprobó ninguna',
    not_computed: 'Sin calcular',
  };

export const PATTERN_NAMES: Readonly<Record<Report['patterns'][number]['pattern'], string>> = {
  autocorrelation: 'Autocorrelación',
  cross_market: 'Entre mercados',
  day_of_week: 'Día de la semana',
  hour_of_day: 'Hora del día',
  volatility_regime: 'Régimen de volatilidad',
};

export const REPORT_SEARCH_STATUS_NAMES: Readonly<
  Record<Report['searches'][number]['status'], string>
> = {
  running: 'En curso',
  completed: 'Terminada',
  interrupted: 'Interrumpida en el tope de 48 h',
};

export const OUTCOME_NAMES: Readonly<Record<Summary['outcome'], string>> = {
  completed: 'Terminada',
  interrupted: 'Interrumpida en el tope de 48 h',
};

const INDICATOR_NAMES: Readonly<Record<Grammar['indicators'][number]['indicator'], string>> = {
  atr: 'ATR',
  bollinger_pct: 'posición en las bandas de Bollinger',
  ema: 'media exponencial',
  highest: 'máximo',
  hour_utc: 'hora UTC',
  lowest: 'mínimo',
  price: 'precio',
  return: 'retorno',
  rsi: 'RSI',
  sma: 'media simple',
  volatility: 'volatilidad',
  weekday_utc: 'día de la semana UTC',
  zscore: 'z-score',
};

const OPERATOR_NAMES: Readonly<Record<Grammar['operators'][number], string>> = {
  crosses_above: 'cruza hacia arriba',
  crosses_below: 'cruza hacia abajo',
  gt: 'mayor que',
  gte: 'mayor o igual que',
  lt: 'menor que',
  lte: 'menor o igual que',
};

/** Un rango `[min, max]`: un solo valor, o «de min a max». */
function rangeText<T>(range: { readonly min: T; readonly max: T }, text: (value: T) => string) {
  return range.min === range.max ? text(range.min) : `de ${text(range.min)} a ${text(range.max)}`;
}

/** Un importe en USD con coma: `9.5` es «9,50 USD». */
function usd(amount: string): string {
  const [units = '', cents] = amount.split('.');
  return cents === undefined ? `${units} USD` : `${units},${cents.padEnd(2, '0')} USD`;
}

function durationUnitText(duration: number, unit: 't' | 's' | 'm'): string {
  if (unit === 't') {
    return duration === 1 ? '1 tick' : `${String(duration)} ticks`;
  }
  return `${String(duration)} ${unit === 's' ? 's' : 'min'}`;
}

function indicatorRangeText(item: Grammar['indicators'][number]): string {
  const name = INDICATOR_NAMES[item.indicator];
  const n =
    item.n === null
      ? ''
      : item.n.min === item.n.max
        ? ` de ${String(item.n.min)} ${item.n.min === 1 ? 'periodo' : 'periodos'}`
        : ` ${rangeText(item.n, String)} periodos`;
  const k = item.k === null ? '' : ` y ${spanishList(item.k.map(decimalText))} desviaciones`;
  return `${name}${n}${k}`;
}

function multiplierText(multiplier: NonNullable<Grammar['multiplier']>): string {
  const stopLoss =
    multiplier.stop_loss === null
      ? 'sin stop loss'
      : `stop loss ${rangeText(multiplier.stop_loss, usd)}`;
  const takeProfit =
    multiplier.take_profit === null
      ? 'sin take profit'
      : `take profit ${rangeText(multiplier.take_profit, usd)}`;
  return `${spanishList(multiplier.multipliers.map((value) => `×${String(value)}`))}; ${stopLoss}; ${takeProfit}; duración máxima ${rangeText(multiplier.max_duration_ms, durationText)}; ${multiplier.exit_rules ? 'con' : 'sin'} condiciones de salida`;
}

/** El papel, el símbolo, las secuencias y las finalistas de validación de cada serie. */
function seriesText(series: Spec['series']): string {
  return series
    .map(
      (item) =>
        `${ROLE_NAMES[item.role]}: ${SYMBOL_NAMES[item.symbol]}, con ${spanishList(item.sequences)}; mide en validación ${String(item.validation_finalists)} ${item.validation_finalists === 1 ? 'finalista' : 'finalistas'}`,
    )
    .join('. ');
}

function methodsText(methods: Spec['methods']): string {
  const { random, evolutionary, optuna } = methods;
  const objectives = optuna.objectives
    .map((objective) => (objective === 'daily_sharpe' ? 'el Sharpe diario' : 'la caída máxima'))
    .join(' y ');
  return [
    `al azar, ${String(random.candidates)} candidatas`,
    `evolutiva, ${String(evolutionary.generations)} generaciones de ${String(evolutionary.population)}, con torneos de ${String(evolutionary.tournament_size)}, cruce ${decimalText(evolutionary.crossover_rate)} y mutación ${decimalText(evolutionary.mutation_rate)}`,
    `Optuna, ${optuna.sampler === 'nsga2' ? 'NSGA-II' : 'TPE'} sobre ${objectives}, ${String(optuna.structures)} estructuras de ${String(optuna.trials_per_structure)} pruebas, en lotes de ${String(optuna.batch_size)}`,
  ].join('; ');
}

/**
 * La especificación de una búsqueda en palabras, una fila por apartado, en el orden del contrato: lo
 * que podía probar antes de mirar ningún resultado (`F2-SEARCH-001`).
 */
export function specRows(spec: Spec): [string, string][] {
  const { grammar, market } = spec;
  return [
    [
      'Mercado',
      `${marketText(market)}; perfil de calidad ${market.quality_profile_id} (${shortHex(market.quality_profile_sha256)})`,
    ],
    ['Serie', intervalText(spec.period)],
    ['Entrenamiento', intervalText(spec.windows.train)],
    ['Validación', intervalText(spec.windows.validation)],
    ['Series y controles', seriesText(spec.series)],
    ['Métrica principal', 'el Sharpe diario'],
    ['Temporalidades', spanishList(grammar.timeframes.map(timeframeText))],
    ['Indicadores', spanishList(grammar.indicators.map(indicatorRangeText))],
    [
      'Reglas',
      `hasta ${String(grammar.max_indicators)} indicadores y ${String(grammar.max_groups)} ${grammar.max_groups === 1 ? 'grupo' : 'grupos'} de entrada de hasta ${String(grammar.max_conditions_per_group)} condiciones; compara con ${spanishList(grammar.operators.map((operator) => OPERATOR_NAMES[operator]))}`,
    ],
    [
      'Constantes',
      grammar.constants.length === 0
        ? 'Ninguna'
        : spanishList(
            grammar.constants.map(
              (item) => `${INDICATOR_NAMES[item.indicator]} ${rangeText(item, decimalText)}`,
            ),
          ),
    ],
    ['Dirección', spanishList(grammar.sides.map((side) => (side === 'up' ? 'sube' : 'baja')))],
    [
      'Horas y días de la entrada',
      `${grammar.entry_hours ? 'prueba' : 'no prueba'} las horas UTC; ${grammar.entry_weekdays ? 'prueba' : 'no prueba'} los días de la semana`,
    ],
    [
      'Multiplicadores',
      grammar.multiplier === null ? 'No los prueba' : multiplierText(grammar.multiplier),
    ],
    [
      'Sube/baja',
      grammar.callput === null
        ? 'No los prueba'
        : `duraciones de ${spanishList(grammar.callput.durations.map((item) => durationUnitText(item.duration, item.duration_unit)))}`,
    ],
    ['Caída máxima', `${decimalText(grammar.max_drawdown_percent)} % del capital, como mucho`],
    [
      'Señales',
      `vencen ${rangeText(grammar.signal_expiry_ms, durationText)} después; entre entradas, ${rangeText(grammar.min_seconds_between_entries, (seconds) => durationText(seconds * 1000))}; ${rangeText(grammar.max_entries_per_day, String)} entradas al día como mucho`,
    ],
    ['Antigüedad máxima de los datos', rangeText(grammar.max_data_age_ms, durationText)],
    ['Métodos', methodsText(spec.methods)],
    [
      'Ejecución',
      `latencia de ${durationText(spec.execution.latency_ms)}; costos ×1; antes de la primera cotización, la primera hacia atrás`,
    ],
    ['Semilla', spec.seed],
    ['Versiones', `motor ${spec.versions.engine}; evaluador ${spec.versions.evaluator}`],
  ];
}
