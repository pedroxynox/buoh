/**
 * El Laboratorio de la web servida por la API (ADR-0022 §10 y §13, PR 5; concepto de interfaz §15): la
 * forma de las respuestas del registro de estrategias, contrastada con los esquemas de
 * `@buoh/contracts`; las reglas en palabras, escritas desde ADR-0022 §2 a §6; la vista en cada
 * estado, sin controles para cambiar nada; y las lecturas de la API, sin el token CSRF. Las versiones
 * son sintéticas: las definiciones válidas de `test-vectors/strategy-definition/v1`, con sus eventos.
 */
import {
  deriveStrategyVersionId,
  strategyVersionSchema,
  strategyVersionsSchema,
  validateStrategyDefinition,
  type StrategyDefinition,
  type StrategyLifecycleEvent,
  type StrategyVersion,
  type StrategyVersions,
} from '@buoh/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { api } from '../src/components/auth/api';
import { LaboratorioReal } from '../src/components/LaboratorioReal';
import {
  conditionText,
  durationText,
  hoursText,
  strategyRules,
} from '../src/components/laboratorio/reglas';
import {
  readStrategyVersion,
  readStrategyVersions,
  STRATEGY_VERSIONS_MAX,
} from '../src/components/laboratorio/respuesta';
import {
  VersionesView,
  VersionView,
  type VersionsState,
  type VersionState,
} from '../src/components/laboratorio/Versiones';

const SEARCH = `sha256:${'1f'.repeat(32)}`;
const ACCOUNT = '01934f3a-7b2c-7d4e-8f60-0a1b2c3d4e5f';

/** Lo común a las definiciones de los vectores. */
const COMMON = {
  strategy_schema_version: '1.0.0',
  indicator_library_version: '1.0.0',
  semantic_version: '1.0.0',
  responsible: ACCOUNT,
  position: { currency: 'USD', initial_capital: '1000', stake: '10', max_drawdown_percent: '50' },
  signals: { signal_expiry_ms: 5000, min_seconds_between_entries: 60, max_entries_per_day: 20 },
  data_policy: { max_data_age_ms: 5000 },
  execution_mode: 'disabled',
  promoted_from: null,
} as const;

const R100_MARKET = {
  source: 'deriv_options',
  symbol: 'R_100',
  data: 'ticks',
  quality_profile_id: 'deriv_options-publication-v1-R_100',
  quality_profile_sha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
} as const;

/** `multup-r100-ticks`: un multiplicador con velas de buoh, horas, días y salida. */
const MULT: StrategyDefinition = {
  ...COMMON,
  strategy_id: 'busqueda-1f1f-c0',
  origin: { kind: 'research_engine', search_id: SEARCH, candidate_number: 0 },
  description: 'Cruce de medias exponenciales con el RSI por debajo de 70.',
  market: { ...R100_MARKET, timeframe: '1m' },
  indicators: [
    { indicator: 'ema', n: 21 },
    { indicator: 'ema', n: 9 },
    { indicator: 'rsi', n: 14 },
  ],
  side: 'up',
  entry: {
    groups: [
      [
        { left: 0, operator: 'crosses_below', right: { kind: 'indicator', index: 1 } },
        { left: 2, operator: 'lt', right: { kind: 'constant', value: '70' } },
      ],
    ],
    hours_utc: [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
    weekdays_utc: [0, 1, 2, 3, 4],
  },
  exit: {
    conditions: [{ left: 0, operator: 'crosses_above', right: { kind: 'indicator', index: 1 } }],
  },
  contract: {
    contract_type: 'MULTUP',
    max_duration_ms: 3_600_000,
    multiplier: 100,
    stop_loss: '5',
    take_profit: '7.5',
  },
};

/** `call-r100-5-ticks`: un sube/baja de ticks. */
const CALL: StrategyDefinition = {
  ...COMMON,
  strategy_id: 'busqueda-1f1f-c7',
  origin: { kind: 'research_engine', search_id: SEARCH, candidate_number: 7 },
  description: 'Sube/baja de 5 ticks cuando el retorno de 3 ticks pasa la volatilidad de 20.',
  market: { ...R100_MARKET, timeframe: 'tick' },
  indicators: [
    { indicator: 'return', n: 3 },
    { indicator: 'volatility', n: 20 },
  ],
  side: 'up',
  entry: {
    groups: [[{ left: 0, operator: 'gt', right: { kind: 'indicator', index: 1 } }]],
    hours_utc: null,
    weekdays_utc: null,
  },
  exit: null,
  contract: { contract_type: 'CALL', duration: { duration: 5, duration_unit: 't' } },
};

/** `put-oro-ticks-5-minutos`: un sube/baja del oro con velas de buoh y sin espera. */
const PUT: StrategyDefinition = {
  ...COMMON,
  strategy_id: 'busqueda-1f1f-c12',
  origin: { kind: 'research_engine', search_id: SEARCH, candidate_number: 12 },
  description: 'Baja de 5 minutos en el oro con el z-score alto desde las 7 UTC.',
  market: {
    source: 'deriv_options',
    symbol: 'frxXAUUSD',
    data: 'ticks',
    quality_profile_id: 'deriv_options-measurement-v2-frxXAUUSD',
    quality_profile_sha256: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
    timeframe: '5m',
  },
  indicators: [{ indicator: 'hour_utc' }, { indicator: 'zscore', n: 20 }],
  side: 'down',
  entry: {
    groups: [
      [
        { left: 0, operator: 'gte', right: { kind: 'constant', value: '7' } },
        { left: 1, operator: 'gt', right: { kind: 'constant', value: '2' } },
      ],
    ],
    hours_utc: null,
    weekdays_utc: null,
  },
  exit: null,
  contract: { contract_type: 'PUT', duration: { duration: 5, duration_unit: 'm' } },
  signals: { signal_expiry_ms: 5000, min_seconds_between_entries: 0, max_entries_per_day: 500 },
};

/** `multdown-bitcoin-velas`: velas de Deriv, dos grupos de entrada y sin límites. */
const CANDLES: StrategyDefinition = {
  ...COMMON,
  strategy_id: 'busqueda-1f1f-c30',
  origin: { kind: 'research_engine', search_id: SEARCH, candidate_number: 30 },
  description: 'Multiplicador a la baja en Bitcoin con velas de Deriv de 15 minutos.',
  market: {
    source: 'deriv_options',
    symbol: 'cryBTCUSD',
    data: 'deriv_candles',
    quality_profile_id: 'deriv_options-lotes-v1-velas',
    quality_profile_sha256: '00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff',
    timeframe: '15m',
  },
  indicators: [
    { indicator: 'atr', n: 14 },
    { indicator: 'bollinger_pct', n: 20, k: '2' },
    { indicator: 'lowest', n: 20 },
    { indicator: 'price' },
  ],
  side: 'down',
  entry: {
    groups: [
      [{ left: 0, operator: 'gt', right: { kind: 'constant', value: '150.5' } }],
      [
        { left: 1, operator: 'lt', right: { kind: 'constant', value: '-0.25' } },
        { left: 2, operator: 'gt', right: { kind: 'indicator', index: 3 } },
      ],
    ],
    hours_utc: null,
    weekdays_utc: [5, 6],
  },
  exit: {
    conditions: [{ left: 1, operator: 'crosses_above', right: { kind: 'constant', value: '0.5' } }],
  },
  contract: {
    contract_type: 'MULTDOWN',
    max_duration_ms: 86_400_000,
    multiplier: 300,
    stop_loss: null,
    take_profit: null,
  },
  position: { ...COMMON.position, max_drawdown_percent: '25.5' },
};

/** `multup-r100-shadow`: la promoción de `MULT`. */
const SHADOW: StrategyDefinition = {
  ...MULT,
  execution_mode: 'shadow',
  promoted_from: {
    version_id: deriveStrategyVersionId(MULT),
    evaluation_id: '01934f3a-7b2c-7d4e-9a11-112233445566',
  },
};

/** La promoción de `PUT`, que no es de demostración. */
const PUT_SHADOW: StrategyDefinition = {
  ...PUT,
  execution_mode: 'shadow',
  promoted_from: {
    version_id: deriveStrategyVersionId(PUT),
    evaluation_id: '01934f3a-7b2c-7d4e-9a11-112233445577',
  },
};

const uuid = (n: number) => `019b76da-a800-7000-8000-${n.toString(16).padStart(12, '0')}`;

function event(
  n: number,
  state: StrategyLifecycleEvent['state'],
  actor: StrategyLifecycleEvent['actor'],
  reason: string,
  recordedAtUtc: string,
): StrategyLifecycleEvent {
  return {
    event_id: uuid(n),
    state,
    actor,
    reason,
    recorded_at_utc: recordedAtUtc,
    audit_event_id: uuid(100 + n),
  };
}

const entry = (
  definition: StrategyDefinition,
  registeredAtUtc: string,
  state: StrategyLifecycleEvent,
  demonstration = false,
) => ({
  version_id: deriveStrategyVersionId(definition),
  registered_at_utc: registeredAtUtc,
  definition,
  state,
  demonstration,
});

/**
 * `MULT` es una candidata de demostración, y `SHADOW`, la versión de shadow que sale de ella;
 * `PUT_SHADOW`, la de shadow de `PUT`, no lo es.
 */
const VERSIONS: StrategyVersions = {
  versions: [
    entry(
      SHADOW,
      '2026-12-10T09:00:00.000Z',
      event(5, 'paused', 'account', 'owner_pause', '2026-12-11T10:00:00.000Z'),
      true,
    ),
    entry(
      PUT_SHADOW,
      '2026-12-09T12:00:00.000Z',
      event(7, 'active', 'account', 'approved', '2026-12-09T12:00:00.000Z'),
    ),
    entry(
      CANDLES,
      '2026-12-09T09:00:00.000Z',
      event(4, 'retired', 'system', 'technical_review_failed', '2026-12-09T09:05:00.000Z'),
    ),
    entry(
      PUT,
      '2026-12-08T09:00:00.000Z',
      event(3, 'reviewed', 'system', 'technical_review_passed', '2026-12-08T09:05:00.000Z'),
    ),
    entry(
      CALL,
      '2026-12-07T09:00:00.000Z',
      event(2, 'draft', 'research_engine', 'frozen', '2026-12-07T09:00:00.000Z'),
    ),
    entry(
      MULT,
      '2026-12-06T09:00:00.000Z',
      event(1, 'reviewed', 'system', 'technical_review_passed', '2026-12-06T09:05:00.000Z'),
      true,
    ),
  ],
  truncated: false,
};

const DETAIL: StrategyVersion = {
  version_id: deriveStrategyVersionId(SHADOW),
  registered_at_utc: '2026-12-10T09:00:00.000Z',
  definition: SHADOW,
  lifecycle: [
    event(5, 'paused', 'account', 'owner_pause', '2026-12-11T10:00:00.000Z'),
    event(6, 'active', 'account', 'promoted', '2026-12-10T09:00:00.000Z'),
  ],
  truncated: false,
};

const DRAFT_DETAIL: StrategyVersion = {
  version_id: deriveStrategyVersionId(CALL),
  registered_at_utc: '2026-12-07T09:00:00.000Z',
  definition: CALL,
  lifecycle: [event(2, 'draft', 'research_engine', 'frozen', '2026-12-07T09:00:00.000Z')],
  truncated: true,
};

describe('las definiciones sintéticas son las válidas de los vectores', () => {
  it('cada una pasa la validación de los contratos', () => {
    for (const definition of [MULT, CALL, PUT, CANDLES, SHADOW, PUT_SHADOW]) {
      expect(validateStrategyDefinition(definition).ok, definition.strategy_id).toBe(true);
    }
    // La identidad de `multup-r100-ticks` en `test-vectors/strategy-definition/v1/valid.json`.
    expect(deriveStrategyVersionId(MULT)).toBe(
      'sha256:1fc4dea6f5fbf559a9efee69254d5db55dff59a1743513fcdeee551d15a770f8',
    );
  });
});

describe('las respuestas del registro, como el contrato', () => {
  const lists: unknown[] = [VERSIONS, { versions: [], truncated: false }];
  const details: StrategyVersion[] = [DETAIL, DRAFT_DETAIL];

  it('acepta lo que acepta el esquema', () => {
    for (const sample of lists) {
      expect(strategyVersionsSchema.safeParse(sample).success).toBe(true);
      expect(readStrategyVersions(sample)).toEqual(sample);
    }
    for (const sample of details) {
      expect(strategyVersionSchema.safeParse(sample).success).toBe(true);
      expect(readStrategyVersion(sample, sample.version_id)).toEqual(sample);
    }
  });

  /** La lista con la primera versión cambiada. */
  const withFirst = (change: (version: Record<string, unknown>) => void): unknown => {
    const copy = structuredClone(VERSIONS) as unknown as {
      versions: Record<string, unknown>[];
    };
    const first = copy.versions[0];
    if (first !== undefined) {
      // Las definiciones comparten objetos (`COMMON`, y `SHADOW` sale de `MULT`), y `structuredClone`
      // conserva esas referencias: sin otra copia, el cambio llegaría también a otras versiones.
      first.definition = structuredClone(first.definition);
      change(first);
    }
    return copy;
  };
  /** Una lista con una sola versión, en borrador, de esa definición. */
  const only = (definition: StrategyDefinition): unknown => ({
    versions: [
      entry(
        definition,
        '2026-12-07T09:00:00.000Z',
        event(
          2,
          definition.execution_mode === 'shadow' ? 'active' : 'draft',
          'research_engine',
          'frozen',
          '2026-12-07T09:00:00.000Z',
        ),
      ),
    ],
    truncated: false,
  });
  /** La lista con un campo de la definición de la primera versión cambiado, por su ruta. */
  const withDefinition = (path: string, value: unknown): unknown =>
    withFirst((version) => {
      const keys = path.split('.');
      const last = keys.pop() ?? '';
      const holder = keys.reduce<unknown>(
        (node, key) => (node as Record<string, unknown>)[key],
        version.definition,
      );
      (holder as Record<string, unknown>)[last] = value;
    });

  it('rechaza, como el esquema, cada regla de la lista', () => {
    const invalid: unknown[] = [
      null,
      [],
      { ...VERSIONS, extra: true },
      { versions: VERSIONS.versions },
      { ...VERSIONS, truncated: 'no' },
      // Cada versión una vez, y como mucho 100.
      { ...VERSIONS, versions: [...VERSIONS.versions, VERSIONS.versions[0]] },
      {
        versions: Array.from({ length: STRATEGY_VERSIONS_MAX + 1 }, (_, index) =>
          entry(
            { ...CALL, strategy_id: `busqueda-c${String(index)}` },
            '2026-12-07T09:00:00.000Z',
            event(2, 'draft', 'research_engine', 'frozen', '2026-12-07T09:00:00.000Z'),
          ),
        ),
        truncated: true,
      },
      withFirst((version) => {
        version.extra = 1;
      }),
      withFirst((version) => {
        version.registered_at_utc = '2026-02-30T09:00:00.000Z';
      }),
      // La marca de demostración, siempre, y booleana.
      withFirst((version) => {
        Reflect.deleteProperty(version, 'demonstration');
      }),
      withFirst((version) => {
        version.demonstration = null;
      }),
      withFirst((version) => {
        version.demonstration = 'true';
      }),
      // Los estados de cada modo: una versión en shadow no es borrador, y una en disabled no es activa.
      withFirst((version) => {
        (version.state as Record<string, unknown>).state = 'draft';
      }),
      {
        versions: [
          entry(
            CALL,
            '2026-12-07T09:00:00.000Z',
            event(2, 'active', 'account', 'x', '2026-12-07T09:00:00.000Z'),
          ),
        ],
        truncated: false,
      },
      // El evento.
      withFirst((version) => {
        (version.state as Record<string, unknown>).actor = 'operator';
      }),
      withFirst((version) => {
        (version.state as Record<string, unknown>).reason = 'Owner pause';
      }),
      withFirst((version) => {
        (version.state as Record<string, unknown>).audit_event_id = 'x';
      }),
      withFirst((version) => {
        (version.state as Record<string, unknown>).recorded_at_utc = '2026-12-11T10:00:00Z';
      }),
      // La definición, campo a campo.
      withDefinition('extra', 1),
      withDefinition('strategy_schema_version', '2.0.0'),
      withDefinition('strategy_id', 'Ab'),
      withDefinition('semantic_version', '1.0'),
      withDefinition('responsible', 'x'),
      withDefinition('origin.kind', 'owner'),
      withDefinition('origin.candidate_number', -1),
      withDefinition('description', ''),
      withDefinition('description', 'texto \u202e al revés'),
      withDefinition('market.symbol', 'R_50'),
      withDefinition('market.timeframe', '2m'),
      withDefinition('market.quality_profile_sha256', 'ABC'),
      withDefinition('indicators', []),
      // Los topes y los rangos de forma.
      withDefinition(
        'indicators',
        Array.from({ length: 7 }, () => ({ indicator: 'price' })),
      ),
      withDefinition(
        'entry.hours_utc',
        Array.from({ length: 24 }, (_, hour) => hour),
      ),
      withDefinition('entry.weekdays_utc', [0, 1, 2, 3, 4, 5, 6]),
      withDefinition('entry.groups.0.1.right', { kind: 'constant', value: '1'.repeat(41) }),
      withDefinition('contract.max_duration_ms', 999),
      withDefinition('contract.max_duration_ms', 86_400_001),
      withDefinition('contract', {
        contract_type: 'CALL',
        duration: { duration: 241, duration_unit: 'm' },
      }),
      withDefinition('contract', {
        contract_type: 'CALL',
        duration: { duration: 0, duration_unit: 't' },
      }),
      withDefinition('signals.max_entries_per_day', 0),
      withDefinition('signals.max_entries_per_day', 501),
      withDefinition('signals.signal_expiry_ms', 60_001),
      withDefinition('signals.min_seconds_between_entries', 86_401),
      withDefinition('data_policy.max_data_age_ms', 999),
      withDefinition('contract.multiplier', 10_001),
      withDefinition('contract', {
        contract_type: 'CALL',
        duration: { duration: 5, duration_unit: 't', extra: 1 },
      }),
      withDefinition('contract', { contract_type: 'CALL', duration: { duration: 5 } }),
      withDefinition(
        'entry.groups.0',
        Array.from({ length: 4 }, () => MULT.entry.groups[0]?.[1]),
      ),
      withDefinition('entry.hours_utc', []),
      withDefinition('entry.weekdays_utc', []),
      withDefinition('description', 'x'.repeat(1001)),
      withDefinition('strategy_id', 'a'.repeat(65)),
      withDefinition('semantic_version', '1234567890.0.0'),
      withDefinition('market.quality_profile_id', 'a'.repeat(129)),
      withFirst((version) => {
        (version.state as Record<string, unknown>).reason = 'a'.repeat(65);
      }),
      // El rango de `n` de cada indicador, por debajo y por encima (ADR-0022 §3).
      ...(
        [
          ['return', 1, 500],
          ['sma', 2, 500],
          ['ema', 2, 500],
          ['rsi', 2, 100],
          ['atr', 2, 100],
          ['volatility', 2, 500],
          ['highest', 2, 500],
          ['lowest', 2, 500],
          ['zscore', 2, 500],
          ['bollinger_pct', 2, 500],
        ] as const
      ).flatMap(([indicator, min, max]) =>
        [min - 1, max + 1].map((n) =>
          withDefinition(
            'indicators.0',
            indicator === 'bollinger_pct' ? { indicator, n, k: '2' } : { indicator, n },
          ),
        ),
      ),
      withDefinition('indicators.0', { indicator: 'macd', n: 12 }),
      withDefinition('indicators.0', { indicator: 'sma', n: 1 }),
      withDefinition('indicators.0', { indicator: 'price', n: 2 }),
      withDefinition('indicators.0', { indicator: 'bollinger_pct', n: 20, k: '4' }),
      withDefinition('side', 'both'),
      withDefinition('entry.groups', []),
      withDefinition('entry.groups.0.0.operator', 'eq'),
      // Una condición que nombra un indicador que no está en la lista.
      withDefinition('entry.groups.0.0.left', 3),
      withDefinition('entry.groups.0.0.right', { kind: 'indicator', index: 5 }),
      withDefinition('entry.groups.0.1.right', { kind: 'constant', value: '70.0' }),
      withDefinition('entry.hours_utc', [24]),
      withDefinition('entry.weekdays_utc', [7]),
      withDefinition('exit', { conditions: [] }),
      withDefinition('contract.stop_loss', '5.555'),
      withDefinition('contract.multiplier', 0),
      withDefinition('contract', {
        contract_type: 'CALL',
        duration: { duration: 5, duration_unit: 'h' },
      }),
      withDefinition('contract.contract_type', 'TOUCH'),
      withDefinition('position.stake', '20'),
      withDefinition('position.max_drawdown_percent', '0'),
      withDefinition('signals.signal_expiry_ms', 999),
      withDefinition('data_policy.max_data_age_ms', 60_001),
      withDefinition('execution_mode', 'real'),
      withDefinition('promoted_from.evaluation_id', 'x'),
    ];
    for (const value of invalid) {
      // Con la identidad de cada definición, para que el esquema no los rechace solo por ella.
      const fixed = withIds(structuredClone(value));
      const label = JSON.stringify(fixed).slice(0, 300);
      expect(schemaRejects(strategyVersionsSchema, fixed), label).toBe(true);
      expect(readStrategyVersions(fixed), label).toBeNull();
    }
    // La identidad, sin recalcularla: su formato.
    const identity = withFirst((version) => {
      version.version_id = 'sha256:abc';
    });
    expect(schemaRejects(strategyVersionsSchema, identity)).toBe(true);
    expect(readStrategyVersions(identity)).toBeNull();
  });

  /** Si el esquema rechaza el valor. */
  function schemaRejects(
    schema: typeof strategyVersionsSchema | typeof strategyVersionSchema,
    value: unknown,
  ): boolean {
    return !schema.safeParse(value).success;
  }

  /** `count` eventos de una versión en shadow, del más nuevo al más viejo, un minuto entre cada uno. */
  const lifecycleOf = (count: number): StrategyLifecycleEvent[] =>
    Array.from({ length: count }, (_, index) =>
      event(
        1000 + index,
        index === count - 1 || index % 2 === 1 ? 'active' : 'paused',
        'account',
        'owner_pause',
        new Date(Date.UTC(2026, 11, 20) - index * 60_000).toISOString(),
      ),
    );

  it('acepta los valores límite de la forma, que el esquema solo rechaza por las reglas entre campos', () => {
    // Varios, como un multiplicador de 10 000, no los admite ningún mercado: el esquema los rechaza
    // por las reglas entre campos, que la web no comprueba.
    const accepted: unknown[] = [
      // El rango de `n` de cada indicador, en sus dos extremos (ADR-0022 §3).
      ...(
        [
          ['return', 1, 500],
          ['sma', 2, 500],
          ['ema', 2, 500],
          ['rsi', 2, 100],
          ['atr', 2, 100],
          ['volatility', 2, 500],
          ['highest', 2, 500],
          ['lowest', 2, 500],
          ['zscore', 2, 500],
          ['bollinger_pct', 2, 500],
        ] as const
      ).flatMap(([indicator, min, max]) =>
        [min, max].map((n) =>
          withDefinition(
            'indicators.0',
            indicator === 'bollinger_pct' ? { indicator, n, k: '2' } : { indicator, n },
          ),
        ),
      ),
      withDefinition('contract', {
        contract_type: 'CALL',
        duration: { duration: 1, duration_unit: 't' },
      }),
      withDefinition('signals.signal_expiry_ms', 1000),
      withDefinition('signals.max_entries_per_day', 1),
      withDefinition('data_policy.max_data_age_ms', 1000),
      withDefinition('strategy_id', 'abc'),
      withDefinition('description', 'x'),
      withDefinition('origin.candidate_number', Number.MAX_SAFE_INTEGER),
      withDefinition('contract.stop_loss', '999999.99'),
      withDefinition('contract.take_profit', '0.01'),
      withDefinition('position.max_drawdown_percent', '0.01'),
      withDefinition('contract.multiplier', 1),
      withDefinition('semantic_version', '1.0.123456789'),
      withFirst((version) => {
        (version.state as Record<string, unknown>).reason = 'a';
      }),
      // Un solo indicador, y seis con el índice 5 a los dos lados de una condición.
      only({
        ...CALL,
        indicators: [{ indicator: 'return', n: 3 }],
        entry: {
          ...CALL.entry,
          groups: [[{ left: 0, operator: 'gt', right: { kind: 'constant', value: '0' } }]],
        },
      }),
      only({
        ...MULT,
        indicators: Array.from({ length: 6 }, () => ({ indicator: 'price' as const })),
        entry: {
          ...MULT.entry,
          groups: [[{ left: 5, operator: 'gt', right: { kind: 'indicator', index: 5 } }]],
        },
        exit: { conditions: [{ left: 0, operator: 'lt', right: { kind: 'indicator', index: 5 } }] },
      }),
      {
        versions: Array.from({ length: STRATEGY_VERSIONS_MAX }, (_, index) =>
          entry(
            { ...CALL, strategy_id: `busqueda-c${String(index)}` },
            '2026-12-07T09:00:00.000Z',
            event(2, 'draft', 'research_engine', 'frozen', '2026-12-07T09:00:00.000Z'),
          ),
        ),
        truncated: true,
      },
      withDefinition(
        'indicators',
        Array.from({ length: 6 }, () => ({ indicator: 'price' })),
      ),
      withDefinition('indicators.0', { indicator: 'return', n: 1 }),
      withDefinition('indicators.0', { indicator: 'sma', n: 500 }),
      withDefinition('indicators.0', { indicator: 'rsi', n: 100 }),
      withDefinition('indicators.0', { indicator: 'bollinger_pct', n: 2, k: '1.5' }),
      withDefinition(
        'entry.groups.0',
        Array.from({ length: 3 }, () => MULT.entry.groups[0]?.[1]),
      ),
      withDefinition(
        'entry.hours_utc',
        Array.from({ length: 23 }, (_, hour) => hour),
      ),
      withDefinition('entry.weekdays_utc', [0, 1, 2, 3, 4, 5]),
      withDefinition('entry.groups.0.1.right', { kind: 'constant', value: '1'.repeat(40) }),
      withDefinition('contract.multiplier', 10_000),
      withDefinition('contract.max_duration_ms', 1000),
      withDefinition('contract', {
        contract_type: 'CALL',
        duration: { duration: 240, duration_unit: 'm' },
      }),
      withDefinition('description', 'x'.repeat(1000)),
      withDefinition('signals.signal_expiry_ms', 60_000),
      withDefinition('signals.min_seconds_between_entries', 86_400),
      withDefinition('signals.max_entries_per_day', 500),
      withDefinition('data_policy.max_data_age_ms', 60_000),
      withDefinition('strategy_id', 'a'.repeat(64)),
      withDefinition('semantic_version', '123456789.0.0'),
      withDefinition('market.quality_profile_id', 'a'.repeat(128)),
      withFirst((version) => {
        (version.state as Record<string, unknown>).reason = 'a'.repeat(64);
      }),
    ];
    for (const value of accepted) {
      const fixed = withIds(structuredClone(value));
      const label = JSON.stringify(fixed).slice(0, 300);
      expect(readStrategyVersions(fixed), label).not.toBeNull();
      const parsed = strategyVersionsSchema.safeParse(fixed);
      if (!parsed.success) {
        expect(onlyRulesBetweenFields(parsed.error.issues), label).toBe(true);
      }
    }
    const full = { ...DETAIL, lifecycle: lifecycleOf(200), truncated: true };
    expect(strategyVersionSchema.safeParse(full).success).toBe(true);
    expect(readStrategyVersion(full, DETAIL.version_id)).toEqual(full);
  });

  it('rechaza, como el esquema, cada regla de una versión, y otra versión que la pedida', () => {
    const invalid: unknown[] = [
      { ...DETAIL, lifecycle: [] },
      { ...DETAIL, lifecycle: [...DETAIL.lifecycle].reverse() },
      {
        ...DETAIL,
        lifecycle: [
          event(7, 'draft', 'research_engine', 'frozen', '2026-12-12T00:00:00.000Z'),
          ...DETAIL.lifecycle,
        ],
      },
      { ...DETAIL, truncated: null },
      { ...DETAIL, state: DETAIL.lifecycle[0] },
      { ...DETAIL, lifecycle: lifecycleOf(201) },
    ];
    for (const value of invalid) {
      expect(schemaRejects(strategyVersionSchema, value)).toBe(true);
      expect(readStrategyVersion(value, DETAIL.version_id)).toBeNull();
    }
    expect(readStrategyVersion(DETAIL, DRAFT_DETAIL.version_id)).toBeNull();
  });

  function seeded(seed: number) {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const POOL: unknown[] = [
    null,
    0,
    1,
    2,
    5,
    20,
    -1,
    1.5,
    '',
    'x',
    '1',
    '2',
    '0.5',
    '-0.25',
    '7.50',
    true,
    false,
    [],
    {},
    'R_100',
    'frxXAUUSD',
    'tick',
    '5m',
    'ticks',
    'deriv_candles',
    'sma',
    'rsi',
    'price',
    'gt',
    'crosses_above',
    'MULTUP',
    'CALL',
    'disabled',
    'shadow',
    'draft',
    'active',
    'retired',
    'account',
    'system',
    '2026-12-07T09:00:00.000Z',
    '2026-12-07T09:00:00Z',
    uuid(42),
    `sha256:${'e'.repeat(64)}`,
    { kind: 'constant', value: '3' },
    { kind: 'indicator', index: 0 },
    { indicator: 'sma', n: 20 },
    { indicator: 'hour_utc' },
  ];

  /** Cambia una cosa al azar: borra, añade o reemplaza un campo, o reordena una lista. */
  function mutate(value: unknown, random: () => number): unknown {
    const copy = structuredClone(value);
    const holders: (Record<string, unknown> | unknown[])[] = [];
    const walk = (node: unknown) => {
      if (Array.isArray(node)) {
        holders.push(node);
        node.forEach(walk);
      } else if (typeof node === 'object' && node !== null) {
        holders.push(node as Record<string, unknown>);
        Object.values(node).forEach(walk);
      }
    };
    walk(copy);
    const holder = holders[Math.floor(random() * holders.length)];
    const pick = structuredClone(POOL[Math.floor(random() * POOL.length)]);
    if (holder === undefined) {
      return pick;
    }
    if (Array.isArray(holder)) {
      const choice = random();
      if (holder.length > 0 && choice < 0.3) {
        holder.splice(Math.floor(random() * holder.length), 1);
      } else if (holder.length > 0 && choice < 0.6) {
        holder.push(structuredClone(holder[Math.floor(random() * holder.length)]));
      } else if (choice < 0.8) {
        holder.reverse();
      } else {
        holder[Math.floor(random() * Math.max(holder.length, 1))] = pick;
      }
      return copy;
    }
    const keys = Object.keys(holder);
    const choice = random();
    const key = keys[Math.floor(random() * keys.length)];
    if (key !== undefined && choice < 0.2) {
      Reflect.deleteProperty(holder, key);
    } else if (choice < 0.3) {
      holder.extra = pick;
    } else if (key !== undefined) {
      holder[key] = pick;
    }
    return copy;
  }

  /**
   * Pone en cada versión con una definición su identidad, que la web no comprueba, para que el hash
   * no sea la única diferencia con el esquema. `deriveStrategyVersionId` solo calcula el JCS y su
   * SHA-256, sin validar.
   */
  function withIds(value: unknown): unknown {
    const fix = (item: unknown) => {
      if (
        typeof item === 'object' &&
        item !== null &&
        'definition' in item &&
        'version_id' in item
      ) {
        try {
          (item as Record<string, unknown>).version_id = deriveStrategyVersionId(
            item.definition as StrategyDefinition,
          );
        } catch {
          // Lo que no tiene JCS no es una definición: se queda con la identidad que tenía.
        }
      }
    };
    if (typeof value === 'object' && value !== null) {
      fix(value);
      const versions = (value as { versions?: unknown }).versions;
      if (Array.isArray(versions)) {
        versions.forEach(fix);
      }
    }
    return value;
  }

  /**
   * Lo que el esquema rechaza y la web acepta solo pueden ser las reglas entre los campos de una
   * definición, que comprueba la API y no la web: fallos `custom` dentro de una `definition`. Un fallo
   * de forma, aunque esté dentro de una definición, no es `custom`.
   */
  function onlyRulesBetweenFields(
    issues: readonly { readonly code: string; readonly path: readonly PropertyKey[] }[],
  ) {
    return (
      issues.length > 0 &&
      issues.every((issue) => issue.code === 'custom' && issue.path.includes('definition'))
    );
  }

  it('da lo mismo que el esquema en miles de respuestas cambiadas al azar, salvo las reglas entre los campos de una definición', () => {
    const random = seeded(2026);
    const cases: {
      read: (value: unknown) => boolean;
      schema: typeof strategyVersionsSchema | typeof strategyVersionSchema;
      base: unknown;
    }[] = [
      {
        read: (value) => readStrategyVersions(value) !== null,
        schema: strategyVersionsSchema,
        base: VERSIONS,
      },
      {
        read: (value) => {
          const id = (value as { version_id?: unknown } | null)?.version_id;
          return readStrategyVersion(value, typeof id === 'string' ? id : '') !== null;
        },
        schema: strategyVersionSchema,
        base: DETAIL,
      },
    ];
    let accepted = 0;
    let onlyByTheWeb = 0;
    for (let round = 0; round < 4000; round += 1) {
      const current = cases[round % cases.length];
      if (current === undefined) {
        continue;
      }
      const { base, read, schema } = current;
      const value = withIds(mutate(round % 5 === 0 ? mutate(base, random) : base, random));
      const web = read(value);
      const label = JSON.stringify(value).slice(0, 1500);
      const parsed = schema.safeParse(value);
      if (parsed.success) {
        expect(web, label).toBe(true);
        accepted += 1;
      } else if (web) {
        expect(onlyRulesBetweenFields(parsed.error.issues), label).toBe(true);
        onlyByTheWeb += 1;
      }
    }
    // Las mutaciones no son todas inválidas: también prueban lo que se acepta.
    expect(accepted).toBeGreaterThan(100);
    expect(onlyByTheWeb).toBeGreaterThan(0);
  }, 60_000);
});

describe('las reglas en palabras (ADR-0022 §2 a §6)', () => {
  it('un multiplicador con velas de buoh, ventana de horas y días, y salida', () => {
    expect(strategyRules(MULT)).toEqual([
      [
        'Mercado',
        'R_100, con velas de 1 min que arma buoh con sus ticks: decide al cerrar cada vela.',
      ],
      ['Dirección', 'A que sube.'],
      [
        'Entra cuando',
        'la media exponencial de 21 velas de 1 min cruza hacia abajo la media exponencial de 9 velas de 1 min y el RSI de 14 velas de 1 min es menor que 70.',
      ],
      ['Horas', 'Solo de 8:00 a 20:59 UTC.'],
      ['Días', 'Solo lunes, martes, miércoles, jueves y viernes, en UTC.'],
      [
        'Sale cuando',
        'la media exponencial de 21 velas de 1 min cruza hacia arriba la media exponencial de 9 velas de 1 min. Los límites de su contrato también la cierran.',
      ],
      [
        'Contrato',
        'Multiplicador al alza (MULTUP) ×100, stop loss de 5 USD, take profit de 7,50 USD y un tiempo máximo de 1 h.',
      ],
      [
        'Posición',
        'Hipotética, nunca una orden: capital de 1000 USD, apuesta fija de 10 USD y como mucho una abierta. Se detiene si la caída llega al 50 % del capital.',
      ],
      [
        'Señales',
        'Cada una vence a los 5 s; al menos 1 min entre dos entradas y como mucho 20 por día UTC.',
      ],
      ['Datos', 'Antigüedad máxima del último dato: 5 s, más el intervalo de su vela.'],
    ]);
  });

  it('un sube/baja de ticks y otro del oro con velas de buoh, sin espera entre entradas', () => {
    const call = new Map(strategyRules(CALL));
    expect(call.get('Mercado')).toBe('R_100, con los ticks de buoh: decide con cada tick.');
    expect(call.get('Entra cuando')).toBe(
      'el retorno de 3 ticks es mayor que la volatilidad de 20 ticks.',
    );
    expect(call.get('Sale cuando')).toBe('Al vencer el contrato.');
    expect(call.get('Contrato')).toBe('Sube/baja: sube (CALL), que dura 5 ticks.');
    expect(call.get('Datos')).toBe('Antigüedad máxima del último dato: 5 s.');
    // Sin ventana de horas ni de días.
    expect(call.has('Horas')).toBe(false);
    expect(call.has('Días')).toBe(false);
    const put = new Map(strategyRules(PUT));
    expect(put.get('Mercado')).toBe(
      'Oro (frxXAUUSD), con velas de 5 min que arma buoh con sus ticks: decide al cerrar cada vela.',
    );
    expect(put.get('Dirección')).toBe('A que baja.');
    expect(put.get('Entra cuando')).toBe(
      'la hora UTC es mayor o igual que 7 y el z-score de 20 velas de 5 min es mayor que 2.',
    );
    expect(put.get('Contrato')).toBe('Sube/baja: baja (PUT), que dura 5 min.');
    expect(put.get('Señales')).toBe(
      'Cada una vence a los 5 s; sin espera entre dos entradas y como mucho 500 por día UTC.',
    );
  });

  it('velas de Deriv, solo para investigar, con dos grupos de entrada y sin límites', () => {
    const rules = new Map(strategyRules(CANDLES));
    expect(rules.get('Mercado')).toBe(
      'Bitcoin (cryBTCUSD), con velas de 15 min hechas con las de 1 min de Deriv: decide al cerrar cada vela. Sirve solo para investigar: no puede pasar a shadow.',
    );
    expect(rules.get('Entra cuando')).toBe(
      'el ATR de 14 velas de 15 min es mayor que 150,5; o bien, la posición en las bandas de Bollinger de 20 velas de 15 min y 2 desviaciones es menor que −0,25 y el mínimo de 20 velas de 15 min anteriores es mayor que el cierre de la vela.',
    );
    expect(rules.get('Días')).toBe('Solo sábado y domingo, en UTC.');
    expect(rules.get('Sale cuando')).toBe(
      'la posición en las bandas de Bollinger de 20 velas de 15 min y 2 desviaciones cruza hacia arriba 0,5. Los límites de su contrato también la cierran.',
    );
    expect(rules.get('Contrato')).toBe(
      'Multiplicador a la baja (MULTDOWN) ×300, sin stop loss, sin take profit y un tiempo máximo de 24 h.',
    );
    expect(rules.get('Posición')).toContain('Se detiene si la caída llega al 25,5 % del capital.');
    // Un multiplicador sin salida por reglas.
    expect(new Map(strategyRules({ ...CANDLES, exit: null })).get('Sale cuando')).toBe(
      'Sin regla de salida: la cierran los límites de su contrato.',
    );
  });

  it('un día de la semana con su nombre, las horas en tramos y las duraciones', () => {
    const weekday: StrategyDefinition = { ...CALL, indicators: [{ indicator: 'weekday_utc' }] };
    expect(
      conditionText({ left: 0, operator: 'lt', right: { kind: 'constant', value: '5' } }, weekday),
    ).toBe('el día de la semana UTC es menor que 5 (sábado)');
    expect(hoursText([8, 9, 10, 14])).toBe('de 8:00 a 10:59 y de 14:00 a 14:59');
    expect(hoursText([0])).toBe('de 0:00 a 0:59');
    expect(durationText(1500)).toBe('1,5 s');
    expect(durationText(90_000)).toBe('90 s');
    expect(durationText(1_800_000)).toBe('30 min');
    expect(durationText(0)).toBe('0 s');
  });
});

describe('la vista del Laboratorio', () => {
  const READ_AT = '2026-12-11T15:50:12.345Z';
  const renderList = (state: VersionsState, selectedId: string | null = null) =>
    renderToStaticMarkup(<VersionesView state={state} selectedId={selectedId} />);
  const renderVersion = (state: VersionState) =>
    renderToStaticMarkup(<VersionView state={state} />);

  it('con versiones: una fila por versión, con su mercado, su contrato, su modo, su estado y la hora de la lectura', () => {
    const html = renderList(
      { kind: 'ready', data: VERSIONS, readAtUtc: READ_AT },
      DETAIL.version_id,
    );
    // La cabecera y una fila por versión.
    expect(html.match(/<tr>/gu)?.length).toBe(1 + VERSIONS.versions.length);
    expect(html).toContain('busqueda-1f1f-c0');
    expect(html).toContain('v1.0.0');
    expect(html).toContain('R_100 · ticks de buoh · velas de 1 min');
    expect(html).toContain('cryBTCUSD · velas de Deriv · velas de 15 min');
    expect(html).toContain('MULTUP ×100');
    expect(html).toContain('CALL · 5 ticks');
    expect(html).toContain('PUT · 5 min');
    expect(html).toContain('Modo: Shadow');
    expect(html).toContain('Modo: Desactivado');
    // La candidata de demostración y su versión de shadow llevan la marca; las demás, no.
    expect(html.match(/Candidata de demostración, sin ventaja demostrada/gu)?.length).toBe(2);
    const rows = html.split('<tr>').slice(2);
    expect(rows.map((row) => row.includes('sin ventaja demostrada'))).toEqual(
      VERSIONS.versions.map((version) => version.demonstration),
    );
    expect(html).toContain(
      'Una candidata de demostración, y la versión de shadow que sale de ella, llevan su marca.',
    );
    // Cada estado con su texto, quién lo puso y su motivo.
    for (const text of ['En pausa', 'Retirada', 'Revisada', 'Borrador']) {
      expect(html).toContain(text);
    }
    expect(html).toContain('Motor de investigación');
    expect(html).toContain('<code>technical_review_failed</code>');
    expect(html).toContain('11 dic 2026, 10:00:00 UTC');
    expect(html).toContain(`${DETAIL.version_id.slice(0, 19)}…`);
    // Un botón por versión, que solo elige cuál se muestra; el elegido lo dice.
    expect(html.match(/<button type="button"/gu)?.length).toBe(VERSIONS.versions.length);
    expect(html.match(/aria-pressed="true"/gu)?.length).toBe(1);
    expect(html).not.toMatch(/<input|<form|Aprobar|Rechazar|Editar/u);
    expect(html).toContain('Leído el 11 dic 2026, 15:50:12 UTC; esta lista no se actualiza sola.');
    expect(html).toContain('Los mercados y los contratos son de Deriv, y las horas, UTC.');
    expect(html).not.toContain('más recientes');
    expect(html).not.toContain('Datos ficticios');
  });

  it('con la lista cortada, lo dice', () => {
    const html = renderList({
      kind: 'ready',
      data: { ...VERSIONS, truncated: true },
      readAtUtc: READ_AT,
    });
    expect(html).toContain('Se muestran las 100 más recientes: hay otras más viejas.');
  });

  it('cargando, vacío y con un error, con el enlace para iniciar sesión si falta', () => {
    const loading = renderList({ kind: 'loading' });
    expect(loading).toContain('Cargando las versiones de estrategia…');
    expect(loading).not.toContain('Leído');
    const empty = renderList({
      kind: 'ready',
      data: { versions: [], truncated: false },
      readAtUtc: READ_AT,
    });
    // Vacío: por qué y qué hacer (concepto de interfaz §5).
    expect(empty).toContain(
      'Todavía no hay versiones de estrategia: el motor de investigación registra aquí cada candidata que congela. Vuelve a abrir la página más tarde.',
    );
    expect(empty).not.toContain('<table');
    const unauthenticated = renderList({
      kind: 'error',
      message: 'Tu sesión no es válida. Vuelve a iniciar sesión.',
      unauthenticated: true,
    });
    expect(unauthenticated).toContain('Tu sesión no es válida');
    expect(unauthenticated).toContain('href="/acceso"');
    const failed = renderList({
      kind: 'error',
      message: 'Ocurrió un error inesperado.',
      unauthenticated: false,
    });
    expect(failed).not.toContain('href="/acceso"');
  });

  it('la versión elegida: su descripción, su origen, de dónde viene, sus reglas y su ciclo de vida', () => {
    const html = renderVersion({ kind: 'ready', data: DETAIL, readAtUtc: READ_AT });
    expect(html).toContain('<h3>busqueda-1f1f-c0 v1.0.0</h3>');
    expect(html).toContain('Cruce de medias exponenciales con el RSI por debajo de 70.');
    expect(html).toContain(DETAIL.version_id);
    expect(html).toContain(
      `Motor de investigación: candidata 0 de la búsqueda ${SEARCH.slice(0, 19)}…`,
    );
    expect(html).toContain(
      `La versión ${deriveStrategyVersionId(MULT).slice(0, 19)}…, con la evaluación 01934f3a-7b2c-7d4e-9a11-112233445566`,
    );
    expect(html).toContain('deriv_options-publication-v1-R_100 (0123456789ab…)');
    expect(html).toContain('<th scope="row">Entra cuando</th>');
    expect(html).toContain('stop loss de 5 USD, take profit de 7,50 USD');
    // Los dos eventos, del más nuevo al más viejo, con su entrada de auditoría.
    expect(html.indexOf('<code>owner_pause</code>')).toBeLessThan(
      html.indexOf('<code>promoted</code>'),
    );
    expect(html).toContain(uuid(106));
    expect(html).toContain('Un cambio de estado no cambia la versión.');
    expect(html).not.toContain('eventos más recientes');
    expect(html).not.toMatch(/<button|<input|<form/u);
    const draft = renderVersion({ kind: 'ready', data: DRAFT_DETAIL, readAtUtc: READ_AT });
    expect(draft).toContain('Ninguna: no es una promoción a shadow');
    expect(draft).toContain('Se muestran los 200 eventos más recientes: hay otros más viejos.');
  });

  it('la versión elegida, antes de elegir, cargando y con un error', () => {
    expect(renderVersion({ kind: 'none' })).toContain(
      'Elige una versión de la lista para ver sus reglas en palabras y su ciclo de vida.',
    );
    expect(renderVersion({ kind: 'loading', versionId: DETAIL.version_id })).toContain(
      'Cargando la versión…',
    );
    const failed = renderVersion({
      kind: 'error',
      versionId: DETAIL.version_id,
      message: 'Ocurrió un error inesperado.',
      unauthenticated: false,
    });
    expect(failed).toContain('No se pudo cargar la versión');
    expect(failed).not.toContain('href="/acceso"');
    // Sin sesión, también aquí el enlace para iniciarla.
    const unauthenticated = renderVersion({
      kind: 'error',
      versionId: DETAIL.version_id,
      message: 'Tu sesión no es válida. Vuelve a iniciar sesión.',
      unauthenticated: true,
    });
    expect(unauthenticated).toContain('href="/acceso"');
  });

  it('la página pide las versiones al abrirse, sin los datos ficticios del escritorio ni controles antes de elegir un informe', () => {
    const html = renderToStaticMarkup(<LaboratorioReal />);
    expect(html).toContain('Versiones de estrategia');
    expect(html).toContain('Cargando las versiones de estrategia…');
    // La tarjeta de la versión elegida y la de su informe solo aparecen con versiones.
    expect(html).not.toContain('Reglas y ciclo de vida');
    expect(html).not.toContain('Informe de evidencia');
    expect(html).not.toMatch(
      /Ruptura de rango|Retorno a la media|Validación por tramos|Pérdida neta/u,
    );
    expect(html).not.toMatch(/<button|<input|<form/u);
    // El ciclo de vida, con quién pausa una versión (ADR-0022 §10; ADR-0026 §4), y lo que todavía
    // no está.
    expect(html).toContain(
      'En pausa: la detiene el motor shadow, por ejemplo por datos degradados o por la caída máxima, la pausa una deriva o la pausa el propietario. Cada pausa lleva su causa. Una detención por datos degradados vuelve sola; las demás, solo si el propietario la reanuda desde esta sección, con un análisis escrito.',
    );
    // Desde el PR 5 de ADR-0026 §13, el motor shadow sigue las versiones aprobadas y la tarjeta de
    // cada una tiene sus acciones: lo que todavía no está son las posiciones y la réplica.
    expect(html).not.toContain('sin que nada la siga');
    expect(html).toContain('Las posiciones hipotéticas de cada versión de shadow');
    // La tarjeta de la versión en el motor de señales solo aparece al elegir una de shadow.
    expect(html).not.toContain('En el motor de señales');
  });
});

describe('las lecturas del registro, sin el token CSRF', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(status: number, body: unknown) {
    const requests: { readonly path: string; readonly init: RequestInit | undefined }[] = [];
    vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
      requests.push({ path, init });
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    return requests;
  }

  const plainGet = (init: RequestInit | undefined) => {
    expect(init?.method).toBe('GET');
    expect(init?.credentials).toBe('same-origin');
    expect(JSON.stringify(init?.headers ?? {})).not.toMatch(/csrf/iu);
    expect(init?.body).toBeUndefined();
  };

  it('la lista: GET al mismo origen, sin cuerpo ni token; sin la forma del contrato, «unexpected»', async () => {
    const requests = stubFetch(200, VERSIONS);
    await expect(api.strategyVersions()).resolves.toEqual(VERSIONS);
    expect(requests[0]?.path).toBe('/api/v2/estrategias');
    plainGet(requests[0]?.init);
    stubFetch(200, { ...VERSIONS, versions: [...VERSIONS.versions, VERSIONS.versions[0]] });
    await expect(api.strategyVersions()).rejects.toMatchObject({ failure: { code: 'unexpected' } });
  });

  it('una versión: por su identidad; otra versión que la pedida es «unexpected», y un error llega con su código', async () => {
    const requests = stubFetch(200, DETAIL);
    await expect(api.strategyVersion(DETAIL.version_id)).resolves.toEqual(DETAIL);
    expect(requests[0]?.path).toBe(`/api/v1/estrategias/${encodeURIComponent(DETAIL.version_id)}`);
    plainGet(requests[0]?.init);
    stubFetch(200, DETAIL);
    await expect(api.strategyVersion(DRAFT_DETAIL.version_id)).rejects.toMatchObject({
      failure: { code: 'unexpected' },
    });
    stubFetch(404, {
      error: { code: 'not_found', request_id: '7c2a4f9e-1f5b-4c3d-9a8e-2b6d0f1e3a5c' },
    });
    await expect(api.strategyVersion(DETAIL.version_id)).rejects.toMatchObject({
      failure: { code: 'not_found' },
    });
  });
});
