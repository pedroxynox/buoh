/**
 * El informe de evidencia y la decisión del propietario en el Laboratorio de la web servida por la
 * API (ADR-0025 §11; PR 7 de su §15; concepto de interfaz §18): la forma de las dos respuestas,
 * contrastada con los esquemas de `@buoh/contracts`, también en miles de respuestas cambiadas al
 * azar; los textos del informe; la tarjeta en cada estado, con los botones que solo abren la
 * confirmación y solo en una versión revisada con su informe; la confirmación, que pide el motivo de
 * un rechazo; y las llamadas a la API: la lectura sin el token CSRF y la decisión con él. Los informes
 * son los de los vectores de la prueba fuera de muestra (`test-vectors/evaluation-oos/v1`), y las
 * definiciones, las de `test-vectors/strategy-definition/v1`, con sus identidades calculadas fuera
 * de packages/contracts.
 */
import { readFileSync } from 'node:fs';

import {
  deriveEvidenceReportId,
  strategyDecisionSchema,
  strategyEvidenceSchema,
  type EvidenceReport,
  type StrategyDecision,
  type StrategyDefinition,
  type StrategyEvidence,
  type StrategyVersion,
} from '@buoh/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { api, describeFailure } from '../src/components/auth/api';
import {
  canConfirm,
  ConfirmacionView,
  decisionRequest,
  EvidenciaView,
  type DecisionDraft,
  type EvidenceState,
} from '../src/components/laboratorio/Evidencia';
import {
  isOwnerText,
  readStrategyDecision,
  readStrategyEvidence,
} from '../src/components/laboratorio/respuesta-evidencia';
import {
  baselineText,
  bettingText,
  frozenSummaryText,
  headline,
  isPromotable,
} from '../src/components/laboratorio/textos-evidencia';

type Json = Record<string, unknown>;

const OOS = JSON.parse(
  readFileSync(
    new URL('../../../test-vectors/evaluation-oos/v1/oos.json', import.meta.url),
    'utf8',
  ),
) as { cases: { name: string; expected: { report: EvidenceReport; report_id: string } }[] };
/** Los informes de una versión confirmada en ticks (PR 3c2 de ADR-0033 §9). */
const CONFIRMED_OOS = JSON.parse(
  readFileSync(
    new URL('../../../test-vectors/evaluation-oos/v1/confirmed.json', import.meta.url),
    'utf8',
  ),
) as typeof OOS;
const VALID = JSON.parse(
  readFileSync(
    new URL('../../../test-vectors/strategy-definition/v1/valid.json', import.meta.url),
    'utf8',
  ),
) as readonly { name: string; definition: StrategyDefinition; version_id: string }[];

function vectorCase(name: string) {
  const found = OOS.cases.find((item) => item.name === name)?.expected;
  if (found === undefined) {
    throw new TypeError(`Falta el vector ${name}.`);
  }
  return found;
}

function definitionVector(name: string) {
  const found = VALID.find((item) => item.name === name);
  if (found === undefined) {
    throw new TypeError(`Falta el vector ${name}.`);
  }
  return found;
}

const FROZEN = definitionVector('multup-r100-ticks');
const SHADOW = definitionVector('multup-r100-shadow');

/** El informe de una respuesta que la prueba sabe que lo tiene. */
function reportIn(evidence: StrategyEvidence): EvidenceReport {
  if (evidence.evidence === null) {
    throw new TypeError('La respuesta no tiene informe.');
  }
  return evidence.evidence.report;
}

const READ_AT = '2027-02-20T09:00:00.000Z';
const AUDIT = '01934f3a-7b2c-7d4e-8f60-00000000a701';

/** La respuesta de la ruta con el informe de un caso de los vectores, sin decisión. */
function evidenceOf(name: string): StrategyEvidence {
  const { report, report_id: reportId } = vectorCase(name);
  return {
    version_id: report.version_id,
    evidence: { report_id: reportId, completed_at_utc: report.composed_at_utc, report },
    decision: null,
  };
}

/** La respuesta con el informe de un caso de una versión confirmada, sin decisión. */
function confirmedOf(name: string): StrategyEvidence {
  const found = CONFIRMED_OOS.cases.find((item) => item.name === name)?.expected;
  if (found === undefined) {
    throw new TypeError(`Falta el vector ${name}.`);
  }
  return {
    version_id: found.report.version_id,
    evidence: {
      report_id: found.report_id,
      completed_at_utc: found.report.composed_at_utc,
      report: found.report,
    },
    decision: null,
  };
}

const CONFIRMED = confirmedOf('confirmada-sin-datos');
const CONFIRMED_DEMONSTRATION = confirmedOf('confirmada-demostracion-sin-datos');
const PASSED = evidenceOf('riqueza-en-200');
const FAILED = evidenceOf('gana-en-entrenamiento-y-pierde-fuera');
const NOT_VALIDATED = evidenceOf('menos-de-30-operaciones');
const NO_DATA = evidenceOf('sin-datos');
const DEMONSTRATION = evidenceOf('demostracion');

const APPROVED: StrategyDecision = {
  version_id: FROZEN.version_id,
  decision: 'approve',
  shadow_version_id: SHADOW.version_id,
  decided_at_utc: '2027-02-17T10:00:00.000Z',
  audit_event_id: AUDIT,
};
const REJECTED: StrategyDecision = {
  version_id: FROZEN.version_id,
  decision: 'reject',
  shadow_version_id: null,
  decided_at_utc: '2027-02-17T10:00:00.000Z',
  audit_event_id: AUDIT,
};

/** La versión congelada de los vectores con su último estado. */
function versionIn(state: 'draft' | 'reviewed' | 'retired'): StrategyVersion {
  return {
    version_id: FROZEN.version_id,
    registered_at_utc: '2026-12-01T00:00:00.000Z',
    definition: FROZEN.definition,
    lifecycle: [
      {
        event_id: '01934f3a-7b2c-7d4e-8f60-00000000e701',
        state,
        actor: state === 'retired' ? 'account' : 'system',
        reason: state === 'retired' ? 'rejected' : 'passed',
        recorded_at_utc: '2026-12-02T00:00:00.000Z',
        audit_event_id: AUDIT,
      },
    ],
    truncated: false,
  };
}

const ready = (data: StrategyEvidence): EvidenceState => ({
  kind: 'ready',
  data,
  readAtUtc: READ_AT,
});
const render = (state: EvidenceState, version: StrategyVersion | null = versionIn('reviewed')) =>
  renderToStaticMarkup(<EvidenciaView state={state} version={version} />);

describe('las respuestas del informe y de la decisión, como el contrato', () => {
  it('acepta el informe de cada caso de los vectores, con y sin decisión, como el esquema', () => {
    for (const item of [...OOS.cases, ...CONFIRMED_OOS.cases]) {
      const evidence = OOS.cases.includes(item) ? evidenceOf(item.name) : confirmedOf(item.name);
      expect(strategyEvidenceSchema.safeParse(evidence).success, item.name).toBe(true);
      expect(readStrategyEvidence(evidence, evidence.version_id), item.name).toEqual(evidence);
      // Después de cada informe: el de la confirmada de demostración se compuso el 2027-03-10.
      const later = '2027-04-01T00:00:00.000Z';
      for (const decision of [
        { ...APPROVED, version_id: evidence.version_id, decided_at_utc: later },
        { ...REJECTED, version_id: evidence.version_id, decided_at_utc: later },
      ]) {
        const decided = { ...evidence, decision };
        expect(strategyEvidenceSchema.safeParse(decided).success, item.name).toBe(true);
        expect(readStrategyEvidence(decided, evidence.version_id), item.name).toEqual(decided);
      }
    }
    const pending = { version_id: FROZEN.version_id, evidence: null, decision: null };
    expect(strategyEvidenceSchema.safeParse(pending).success).toBe(true);
    expect(readStrategyEvidence(pending, FROZEN.version_id)).toEqual(pending);
  });

  it('rechaza, como el esquema, las reglas que la vista necesita, y otra versión que la pedida', () => {
    const report = reportIn(PASSED);
    const withReport = (change: (copy: Json) => void): StrategyEvidence => {
      const copy = structuredClone(report) as unknown as Json;
      change(copy);
      const changed = copy as unknown as EvidenceReport;
      return {
        ...PASSED,
        evidence: {
          report_id: deriveEvidenceReportId(changed),
          completed_at_utc: report.composed_at_utc,
          report: changed,
        },
      };
    };
    const wrong: readonly (readonly [string, StrategyEvidence])[] = [
      ['un campo de más', { ...PASSED, extra: 1 } as unknown as StrategyEvidence],
      ['un código con passed', withReport((copy) => (copy.code = 'insufficient_sample'))],
      ['no validada sin código', withReport((copy) => (copy.outcome = 'not_validated'))],
      ['la prueba sin resultado', withReport((copy) => (copy.out_of_sample = null))],
      ['el resultado sin su prueba por apuestas', withReport((copy) => (copy.betting = null))],
      [
        'un criterio de promoción en una de demostración',
        withReport((copy) => {
          (copy.pre_registration as Json).demonstration = true;
        }),
      ],
      ['el informe de otra versión', withReport((copy) => (copy.version_id = SHADOW.version_id))],
      [
        'las variantes desordenadas',
        withReport((copy) => {
          (copy.variants as unknown[]).reverse();
        }),
      ],
      ['una decisión sin informe', { ...PASSED, evidence: null, decision: APPROVED }],
      [
        'una decisión antes del informe',
        { ...PASSED, decision: { ...APPROVED, decided_at_utc: '2027-02-01T00:00:00.000Z' } },
      ],
      [
        'aprobar sin versión de shadow',
        { ...PASSED, decision: { ...APPROVED, shadow_version_id: null } },
      ],
      [
        'rechazar con versión de shadow',
        { ...PASSED, decision: { ...REJECTED, shadow_version_id: SHADOW.version_id } },
      ],
    ];
    for (const [name, value] of wrong) {
      expect(strategyEvidenceSchema.safeParse(value).success, name).toBe(false);
      expect(readStrategyEvidence(value, FROZEN.version_id), name).toBeNull();
    }
    expect(readStrategyEvidence(PASSED, SHADOW.version_id)).toBeNull();
  });

  it('una versión confirmada en ticks: su confirmación es la de su registro previo, con su búsqueda en velas (PR 3d3 de ADR-0033 §9)', () => {
    const report = reportIn(CONFIRMED);
    const withReport = (change: (copy: Json) => void): StrategyEvidence => {
      const copy = structuredClone(report) as unknown as Json;
      change(copy);
      const changed = copy as unknown as EvidenceReport;
      return {
        ...CONFIRMED,
        evidence: {
          report_id: deriveEvidenceReportId(changed),
          completed_at_utc: report.composed_at_utc,
          report: changed,
        },
      };
    };
    const confirmationOf = (copy: Json) => copy.confirmation as Json;
    const familiesOf = (copy: Json) => (copy.pre_registration as Json).confirmation as Json;
    const wrong: readonly (readonly [string, StrategyEvidence])[] = [
      [
        'sin la confirmación del informe',
        withReport((copy) => {
          Reflect.deleteProperty(copy, 'confirmation');
        }),
      ],
      [
        'sin la del registro previo',
        withReport((copy) => {
          Reflect.deleteProperty(copy.pre_registration as Json, 'confirmation');
        }),
      ],
      [
        'otra confirmación',
        withReport((copy) => {
          confirmationOf(copy).confirmation_id = `sha256:${'e'.repeat(64)}`;
        }),
      ],
      [
        'otra búsqueda en velas que su origen',
        withReport((copy) => {
          confirmationOf(copy).search_id = `sha256:${'e'.repeat(64)}`;
        }),
      ],
      [
        'una validación en velas que no es entera',
        withReport((copy) => {
          (confirmationOf(copy).candle_validation as Json).metric_micros = 1.5;
        }),
      ],
      [
        'una confirmada que no es del oro',
        withReport((copy) => {
          ((copy.pre_registration as Json).universe as Json).symbol = 'R_100';
        }),
      ],
      [
        'una familia sin su entrenamiento',
        withReport((copy) => {
          Reflect.deleteProperty(familiesOf(copy).ticks as Json, 'train');
        }),
      ],
      [
        'la confirmación en uno que no la tiene',
        (() => {
          const plain = structuredClone(reportIn(PASSED)) as unknown as Json;
          plain.confirmation = structuredClone(report.confirmation);
          const changed = plain as unknown as EvidenceReport;
          return {
            ...PASSED,
            evidence: {
              report_id: deriveEvidenceReportId(changed),
              completed_at_utc: changed.composed_at_utc,
              report: changed,
            },
          };
        })(),
      ],
    ];
    for (const [name, value] of wrong) {
      expect(strategyEvidenceSchema.safeParse(value).success, name).toBe(false);
      expect(readStrategyEvidence(value, value.version_id), name).toBeNull();
    }
  });

  it('la respuesta de una decisión es la pedida, de la versión pedida', () => {
    expect(strategyDecisionSchema.safeParse(APPROVED).success).toBe(true);
    expect(readStrategyDecision(APPROVED, FROZEN.version_id, 'approve')).toEqual(APPROVED);
    expect(readStrategyDecision(REJECTED, FROZEN.version_id, 'reject')).toEqual(REJECTED);
    expect(readStrategyDecision(APPROVED, FROZEN.version_id, 'reject')).toBeNull();
    expect(readStrategyDecision(APPROVED, SHADOW.version_id, 'approve')).toBeNull();
    expect(
      readStrategyDecision({ ...APPROVED, shadow_version_id: null }, FROZEN.version_id, 'approve'),
    ).toBeNull();
    expect(readStrategyDecision({ ...REJECTED, extra: 1 }, FROZEN.version_id, 'reject')).toBeNull();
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
    true,
    0,
    -1,
    30,
    1.5,
    '',
    'x',
    [],
    {},
    'passed',
    'demonstration',
    'not_validated',
    'insufficient_sample',
    'approve',
    'reject',
    '200',
    '0.500000',
    '1.000000',
    '-0.000001',
    'ticks',
    '2027-02-03T12:05:00.000Z',
    '2027-02-03T12:05:00Z',
    'a'.repeat(64),
    `sha256:${'e'.repeat(64)}`,
    AUDIT,
  ];

  /** Cambia una cosa al azar: borra, añade o reemplaza un campo, o reordena una lista. */
  function mutate(value: unknown, random: () => number): unknown {
    const copy = structuredClone(value);
    const holders: (Json | unknown[])[] = [];
    const walk = (node: unknown) => {
      if (Array.isArray(node)) {
        holders.push(node);
        node.forEach(walk);
      } else if (typeof node === 'object' && node !== null) {
        holders.push(node as Json);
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

  /** Pone la identidad del informe, que la web no comprueba, para que no sea la única diferencia. */
  function withReportId(value: unknown): unknown {
    const evidence = (value as Json | null)?.evidence as Json | null | undefined;
    if (typeof evidence === 'object' && evidence !== null) {
      try {
        evidence.report_id = deriveEvidenceReportId(evidence.report as EvidenceReport);
      } catch {
        // Sin JCS no es un informe: se queda con la identidad que tenía.
      }
    }
    return value;
  }

  it('da lo mismo que el esquema en miles de respuestas cambiadas al azar, salvo las reglas entre campos del informe que no mira', () => {
    const random = seeded(2026_12_23);
    const bases = [
      PASSED,
      FAILED,
      NOT_VALIDATED,
      NO_DATA,
      DEMONSTRATION,
      CONFIRMED,
      CONFIRMED_DEMONSTRATION,
    ].flatMap((item) => [
      item,
      { ...item, decision: { ...APPROVED, version_id: item.version_id, decided_at_utc: READ_AT } },
    ]);
    let accepted = 0;
    let onlyByTheWeb = 0;
    for (let round = 0; round < 3000; round += 1) {
      const base = bases[round % bases.length];
      const value = withReportId(mutate(round % 5 === 0 ? mutate(base, random) : base, random));
      const id = (value as Json | null)?.version_id;
      const web = readStrategyEvidence(value, typeof id === 'string' ? id : '') !== null;
      const label = JSON.stringify(value).slice(0, 1500);
      const parsed = strategyEvidenceSchema.safeParse(value);
      if (parsed.success) {
        expect(web, label).toBe(true);
        accepted += 1;
      } else if (web) {
        // Solo reglas entre campos dentro del informe, que comprueba la API.
        expect(
          parsed.error.issues.every(
            (issue) => issue.code === 'custom' && issue.path[0] === 'evidence',
          ),
          label,
        ).toBe(true);
        onlyByTheWeb += 1;
      }
    }
    expect(accepted).toBeGreaterThan(100);
    expect(onlyByTheWeb).toBeGreaterThan(0);
  }, 60_000);

  it('el texto del propietario cabe en su contrato', () => {
    expect(isOwnerText('No me convence: muestra corta.')).toBe(true);
    expect(isOwnerText('')).toBe(false);
    expect(isOwnerText('a'.repeat(1000))).toBe(true);
    expect(isOwnerText('a'.repeat(1001))).toBe(false);
    expect(isOwnerText('con\u0007control')).toBe(false);
    expect(isOwnerText('con\u202Edirección')).toBe(false);
    expect(isOwnerText('dos\nlíneas')).toBe(true);
  });
});

describe('los textos del informe (ADR-0025 §7 y §11)', () => {
  const reportOf = reportIn;

  it('cómo terminó, arriba, y si se puede aprobar', () => {
    expect(headline(reportOf(PASSED)).title).toBe('Superó su criterio de promoción');
    expect(headline(reportOf(FAILED)).title).toBe('No superó su criterio de promoción');
    expect(headline(reportOf(NOT_VALIDATED))).toMatchObject({
      title: 'No validada',
      text: 'Tuvo menos de 30 operaciones fuera de muestra (insufficient_sample). Se puede rechazar, no aprobar.',
    });
    expect(headline(reportOf(NO_DATA)).text).toContain('(data_unavailable)');
    expect(headline(reportOf(DEMONSTRATION)).title).toBe(
      'Candidata de demostración, sin ventaja demostrada',
    );
    expect(
      [PASSED, FAILED, NOT_VALIDATED, NO_DATA, DEMONSTRATION].map((item) =>
        isPromotable(reportOf(item)),
      ),
    ).toEqual([true, false, false, false, true]);
  });

  it('la prueba por apuestas, la línea base y las versiones del símbolo', () => {
    expect(bettingText({ trades: 70, wealth: '200.063700', threshold: '200', invalid: null })).toBe(
      'Riqueza de 200,0637 con 70 operaciones: llega a su umbral de 200, que sin ventaja se alcanza como mucho un 0,5 % de las veces.',
    );
    expect(
      bettingText({
        trades: 40,
        wealth: '1.000000',
        threshold: '200',
        invalid: 'overlapping_trades',
      }),
    ).toBe(
      'Riqueza de 1 con 40 operaciones: no llega a su umbral de 200, que sin ventaja se alcanza como mucho un 0,5 % de las veces; no vale: una operación empezó antes de liquidarse la anterior.',
    );
    expect(baselineText({ no_edge_cents: -4900, tie_fraction: '0.100000' })).toBe(
      'No operar da 0,00 USD; las mismas operaciones con un precio sin tendencia darían −49,00 USD, con un 10 % de empates, que pierden (una aproximación).',
    );
    expect(frozenSummaryText(reportOf(PASSED))).toBe(
      '4 versiones congeladas de R_100 desde la primera, con esta: 1 superó su criterio de promoción y 1 espera su prueba. Con muchas versiones, alguna puede pasar por azar.',
    );
  });
});

describe('la tarjeta del informe', () => {
  it('antes de elegir, cargando, con un error y sin informe todavía', () => {
    expect(render({ kind: 'none' })).toContain(
      'Elige una versión de la lista para ver su informe de evidencia',
    );
    expect(render({ kind: 'loading', versionId: FROZEN.version_id })).toContain(
      'Cargando el informe…',
    );
    const failed = render({
      kind: 'error',
      versionId: FROZEN.version_id,
      message: 'Tu sesión no es válida. Vuelve a iniciar sesión.',
      unauthenticated: true,
    });
    expect(failed).toContain('No se pudo cargar el informe');
    expect(failed).toContain('href="/acceso"');
    const pending = render(
      ready({ version_id: FROZEN.version_id, evidence: null, decision: null }),
      versionIn('draft'),
    );
    expect(pending).toContain('Todavía no tiene informe');
    expect(pending).not.toMatch(/<button/u);
    const shadow = render(
      ready({ version_id: SHADOW.version_id, evidence: null, decision: null }),
      {
        ...versionIn('reviewed'),
        version_id: SHADOW.version_id,
        definition: SHADOW.definition,
      },
    );
    expect(shadow).toContain('Es una versión de shadow');
  });

  it('un informe que pasó, revisada: cada cifra con su contexto, y los dos botones, que solo abren la confirmación', () => {
    const html = render(ready(PASSED));
    expect(html).toContain('Superó su criterio de promoción');
    expect(html).toContain('Resultado neto fuera de muestra, después de costos');
    expect(html).toContain('112,77 USD');
    // El bloque de contexto de cada cifra (concepto de interfaz §4), en las tres ventanas.
    expect(html.match(/<dt>Origen<\/dt>/gu)?.length).toBe(3);
    expect(html).toContain('Resultado neto en entrenamiento, después de costos');
    for (const term of [
      'Origen',
      'Período',
      'Muestra',
      'Costes',
      'Pérdidas',
      'Drawdown máximo',
      'Versión',
    ]) {
      expect(html).toContain(`<dt>${term}</dt>`);
    }
    expect(html).toContain(
      'Simulación con hipótesis declaradas, no un resultado de shadow ni real.',
    );
    expect(html).toContain('llega a su umbral de 200');
    expect(html).toContain('Lo calcula el VPS del motor: solo puede impedir una congelación');
    expect(html).toContain('Las versiones congeladas del símbolo');
    expect(html).toContain('(esta)');
    expect(html).toContain('Registro previo');
    expect(html).not.toContain('Candidata de demostración');
    expect(html.match(/<button type="button"/gu)?.length).toBe(2);
    expect(html).toContain('Aprobar para shadow…');
    expect(html).toContain('Rechazar…');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).not.toMatch(/<input|<form|<textarea/u);
    expect(html).toContain(
      'Leído el 20 feb 2027, 09:00:00 UTC; este informe no se actualiza solo.',
    );
  });

  it('uno que no pasó o no validado solo se rechaza; uno de demostración lo dice en cada sitio', () => {
    for (const evidence of [FAILED, NOT_VALIDATED, NO_DATA]) {
      const html = render(ready(evidence));
      expect(html).not.toContain('Aprobar para shadow');
      expect(html).toContain('Rechazar…');
      expect(html).toContain('solo se puede rechazar');
    }
    expect(render(ready(NOT_VALIDATED))).toContain('No validada');
    expect(render(ready(NO_DATA))).toContain('Sin resultado fuera de muestra');
    const demo = render(ready(DEMONSTRATION));
    expect(
      demo.match(/Candidata de demostración, sin ventaja demostrada/gu)?.length,
    ).toBeGreaterThanOrEqual(3);
    expect(demo).toContain('Aprobar para shadow, como demostración…');
    expect(demo).toContain('Ninguno: una candidata de demostración no tiene criterio de ventaja.');
  });

  it('una versión confirmada en ticks: de dónde sale, sus dos familias y su validación en velas, marcada «No es evidencia»', () => {
    const report = reportIn(CONFIRMED);
    const html = render(ready(CONFIRMED));
    expect(html).toContain('Confirmada en ticks');
    expect(html).toContain(
      `esta es la versión en ticks de la finalista ${String(report.pre_registration.origin.candidate_number)}`,
    );
    expect(html).toContain(report.confirmation?.search_id);
    expect(html).toContain(report.confirmation?.confirmation_id);
    const families = report.pre_registration.confirmation;
    expect(html).toContain(
      `${String(families?.candles.validation.n)} mediciones en validación y ${String(families?.candles.train.n)} mediciones en entrenamiento`,
    );
    expect(html).toContain(
      `${String(families?.ticks.validation.n)} mediciones en validación y ${String(families?.ticks.train.n)} mediciones en entrenamiento`,
    );
    expect(html).toContain('Su validación en velas de Deriv');
    expect(html).toContain('No es evidencia');
    // 184 250 millonésimas y 212 operaciones, las del vector.
    expect(html).toContain('Sharpe diario 0,18425; 212 operaciones');
    expect(html).toContain(
      'Recalculada por buoh desde las listas de sus búsquedas y las filas del resumen de su confirmación; es la unión de la de su búsqueda en velas y la de ticks del oro',
    );
    expect(html).toContain('Sale de una búsqueda en velas de Deriv confirmada en ticks');
    expect(html).toContain('Su búsqueda en velas solo tiene el control de la serie barajada');
    const plain = render(ready(PASSED));
    expect(plain).not.toContain('Confirmada en ticks');
    expect(plain).not.toContain('No es evidencia');
    const demo = render(ready(CONFIRMED_DEMONSTRATION));
    expect(demo).toContain('Confirmada en ticks');
    expect(demo).toContain('Candidata de demostración, sin ventaja demostrada');
    // La de demostración tiene una búsqueda en velas afirmada por el VPS.
    expect(demo).toContain(
      'Afirmada por el VPS en alguna búsqueda, sin recalcular; es la unión de la de su búsqueda en velas y la de ticks del oro',
    );
  });

  it('una versión de shadow muestra el informe de la congelada, con su marca de demostración y su aprobación', () => {
    const shadow: StrategyVersion = {
      version_id: SHADOW.version_id,
      registered_at_utc: '2027-02-17T10:00:00.000Z',
      definition: SHADOW.definition,
      lifecycle: [
        {
          event_id: '01934f3a-7b2c-7d4e-8f60-00000000e702',
          state: 'active',
          actor: 'account',
          reason: 'approved',
          recorded_at_utc: '2027-02-17T10:00:00.000Z',
          audit_event_id: AUDIT,
        },
      ],
      truncated: false,
    };
    const html = render(ready({ ...DEMONSTRATION, decision: APPROVED }), shadow);
    expect(html).toContain(
      `Esta versión de shadow viene de la versión congelada ${FROZEN.version_id.slice(0, 19)}…, con sus mismas reglas`,
    );
    expect(html).toContain('Candidata de demostración, sin ventaja demostrada');
    expect(html).toContain('Aprobada para shadow');
    expect(html).not.toMatch(/<button/u);
  });

  it('con la decisión tomada, o fuera de reviewed, no hay botones', () => {
    const approved = render(ready({ ...PASSED, decision: APPROVED }));
    expect(approved).toContain('Aprobada para shadow');
    expect(approved).toContain(`su versión de shadow es ${SHADOW.version_id.slice(0, 19)}…`);
    expect(approved).not.toMatch(/<button/u);
    const rejected = render(ready({ ...PASSED, decision: REJECTED }), versionIn('retired'));
    expect(rejected).toContain('Rechazada el 17 feb 2027, 10:00:00 UTC: está retirada');
    expect(rejected).not.toMatch(/<button/u);
    for (const version of [versionIn('retired'), versionIn('draft'), null]) {
      const html = render(ready(PASSED), version);
      expect(html).not.toMatch(/<button/u);
      expect(html).toContain('solo se aprueba o se rechaza una versión revisada con su informe');
    }
  });
});

describe('la confirmación de la decisión', () => {
  const report = reportIn(PASSED);
  const demo = reportIn(DEMONSTRATION);
  const draft = (overrides: Partial<DecisionDraft> = {}): DecisionDraft => ({
    versionId: FROZEN.version_id,
    decision: 'approve',
    text: '',
    status: 'editing',
    ...overrides,
  });

  it('aprobar admite el texto vacío; rechazar pide su motivo; enviando, nada se puede pulsar', () => {
    expect(canConfirm(draft())).toBe(true);
    expect(decisionRequest(draft({ text: '  ' }))).toEqual({ decision: 'approve', text: null });
    expect(decisionRequest(draft({ text: ' Pasa. ' }))).toEqual({
      decision: 'approve',
      text: 'Pasa.',
    });
    expect(canConfirm(draft({ decision: 'reject' }))).toBe(false);
    expect(canConfirm(draft({ decision: 'reject', text: '   ' }))).toBe(false);
    expect(canConfirm(draft({ decision: 'reject', text: 'Muestra corta.' }))).toBe(true);
    expect(canConfirm(draft({ decision: 'reject', text: 'a'.repeat(1001) }))).toBe(false);
    expect(canConfirm(draft({ status: 'sending' }))).toBe(false);
  });

  it('dice lo que hace, con la marca de demostración, y el fallo con su texto', () => {
    const approve = renderToStaticMarkup(<ConfirmacionView draft={draft()} report={report} />);
    expect(approve).toContain('para shadow?');
    expect(approve).toContain('sin enviar órdenes ni usar dinero');
    expect(approve).toContain('No se puede deshacer');
    expect(approve).toContain('(opcional, queda en la auditoría)');
    expect(approve).toContain('Sí, aprobar para shadow');
    expect(approve).not.toContain('disabled=""');
    const reject = renderToStaticMarkup(
      <ConfirmacionView draft={draft({ decision: 'reject' })} report={report} />,
    );
    expect(reject).toContain('Rechazarla la retira: es su último estado');
    expect(reject).toContain('(obligatorio, queda en la auditoría)');
    expect(reject).toContain('required=""');
    expect(reject).toMatch(
      /<button type="button" class="b-button" disabled="">Sí, rechazar y retirar/u,
    );
    const demonstration = renderToStaticMarkup(<ConfirmacionView draft={draft()} report={demo} />);
    expect(demonstration).toContain('Candidata de demostración, sin ventaja demostrada');
    expect(demonstration).toContain('solo sirve para demostrar el motor shadow');
    const failed = renderToStaticMarkup(
      <ConfirmacionView
        draft={draft({ status: 'error', message: 'Esta versión ya está decidida.' })}
        report={report}
      />,
    );
    expect(failed).toContain('No se aplicó');
    expect(failed).toContain('Esta versión ya está decidida.');
  });
});

describe('las llamadas del informe y de la decisión', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(responses: readonly (readonly [number, unknown])[]) {
    const requests: { readonly path: string; readonly init: RequestInit | undefined }[] = [];
    let index = 0;
    vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
      requests.push({ path, init });
      const [status, body] = responses[Math.min(index, responses.length - 1)] ?? [500, {}];
      index += 1;
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    return requests;
  }

  it('el informe: GET de la versión, sin cuerpo ni token; otra versión es «unexpected»', async () => {
    const requests = stubFetch([[200, PASSED]]);
    await expect(api.strategyEvidence(FROZEN.version_id)).resolves.toEqual(PASSED);
    expect(requests[0]?.path).toBe(
      `/api/v1/estrategias/${encodeURIComponent(FROZEN.version_id)}/informe`,
    );
    expect(requests[0]?.init?.method).toBe('GET');
    expect(JSON.stringify(requests[0]?.init?.headers ?? {})).not.toMatch(/csrf/iu);
    expect(requests[0]?.init?.body).toBeUndefined();
    stubFetch([[200, PASSED]]);
    await expect(api.strategyEvidence(SHADOW.version_id)).rejects.toMatchObject({
      failure: { code: 'unexpected' },
    });
  });

  it('la decisión: pide el token CSRF y lo manda con su cuerpo; un rechazo llega con su motivo', async () => {
    const csrf = 'c'.repeat(64);
    const requests = stubFetch([
      [200, { csrf_token: csrf }],
      [200, REJECTED],
    ]);
    await expect(
      api.decideStrategy(FROZEN.version_id, { decision: 'reject', text: 'Muestra corta.' }),
    ).resolves.toEqual(REJECTED);
    expect(requests.map((item) => `${item.init?.method ?? ''} ${item.path}`)).toEqual([
      'GET /api/v1/sesion',
      `POST /api/v1/estrategias/${encodeURIComponent(FROZEN.version_id)}/decision`,
    ]);
    expect(requests[1]?.init?.headers).toEqual({
      'content-type': 'application/json',
      'x-csrf-token': csrf,
    });
    expect(JSON.parse(requests[1]?.init?.body as string)).toEqual({
      decision: 'reject',
      text: 'Muestra corta.',
    });
    // Otra decisión que la pedida es «unexpected».
    stubFetch([
      [200, { csrf_token: csrf }],
      [200, APPROVED],
    ]);
    await expect(
      api.decideStrategy(FROZEN.version_id, { decision: 'reject', text: 'Muestra corta.' }),
    ).rejects.toMatchObject({ failure: { code: 'unexpected' } });
    stubFetch([
      [200, { csrf_token: csrf }],
      [
        422,
        {
          error: {
            code: 'decision_rejected',
            request_id: '7c2a4f9e-1f5b-4c3d-9a8e-2b6d0f1e3a5c',
            reason: 'not_promotable',
          },
        },
      ],
    ]);
    const failure = await api
      .decideStrategy(FROZEN.version_id, { decision: 'approve', text: null })
      .then(
        () => null,
        (caught: unknown) => (caught as { failure: Parameters<typeof describeFailure>[0] }).failure,
      );
    expect(failure).toMatchObject({ code: 'decision_rejected', decisionReason: 'not_promotable' });
    expect(describeFailure(failure ?? { code: 'unexpected' })).toBe(
      'Esta versión no superó su criterio de promoción y no es de demostración: solo se puede rechazar.',
    );
    // Sin sesión, no llega a mandar la decisión.
    const without = stubFetch([
      [
        401,
        { error: { code: 'unauthenticated', request_id: '7c2a4f9e-1f5b-4c3d-9a8e-2b6d0f1e3a5c' } },
      ],
    ]);
    await expect(
      api.decideStrategy(FROZEN.version_id, { decision: 'approve', text: null }),
    ).rejects.toMatchObject({ failure: { code: 'unauthenticated' } });
    expect(without).toHaveLength(1);
  });
});
