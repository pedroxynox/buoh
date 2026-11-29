import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  deriveStrategyVersionId,
  STRATEGY_DEFINITION_ERROR_CODES,
  strategyDefinitionSchema,
  validateStrategyDefinition,
  type StrategyDefinition,
} from '../src/index.js';

// Vectores compartidos con el motor de investigación (ADR-0022 §11): los errores esperados salen de
// la ADR, y los identificadores, del JCS calculado fuera de este paquete.
const root = new URL('../../../test-vectors/strategy-definition/v1/', import.meta.url);
const read = (name: string): Buffer => readFileSync(new URL(name, root));

interface ManifestFile {
  bytes: number;
  path: string;
  sha256: string;
}

interface ValidVector {
  definition: StrategyDefinition;
  name: string;
  version_id: string;
}

interface InvalidVector {
  errors: { code: string; path: (number | string)[] }[];
  input: unknown;
  name: string;
}

const manifest = JSON.parse(read('manifest.json').toString('utf8')) as {
  files: ManifestFile[];
  vector_id: string;
};
// Sin red, reloj real ni azar (ADR-0022 §12, como F1-VECTOR-001): las guardas se ponen después de
// leer los vectores.
beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2099-12-31T23:59:59.999Z'), toFake: ['Date'] });
  vi.spyOn(Math, 'random').mockImplementation(() => {
    throw new Error('Math.random no está permitido en la validación.');
  });
  vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => {
    throw new Error('crypto.randomUUID no está permitido en la validación.');
  });
  vi.stubGlobal('fetch', () => {
    throw new Error('La red no está permitida en la validación.');
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const valid = JSON.parse(read('valid.json').toString('utf8')) as ValidVector[];
const invalid = JSON.parse(read('invalid.json').toString('utf8')) as InvalidVector[];

describe('vectores de StrategyDefinition', () => {
  it('coinciden con su manifiesto, byte a byte', () => {
    expect(manifest.vector_id).toBe('strategy-definition-v1');
    expect(manifest.files.map((file) => file.path)).toEqual(['invalid.json', 'valid.json']);
    for (const file of manifest.files) {
      const bytes = read(file.path);
      expect(bytes.length, file.path).toBe(file.bytes);
      expect(createHash('sha256').update(bytes).digest('hex'), file.path).toBe(file.sha256);
    }
  });

  it('tienen nombres únicos y solo códigos de la lista cerrada', () => {
    const names = [...valid, ...invalid].map((vector) => vector.name);
    expect(new Set(names).size).toBe(names.length);
    for (const vector of invalid) {
      for (const item of vector.errors) {
        expect(STRATEGY_DEFINITION_ERROR_CODES, vector.name).toContain(item.code);
      }
    }
  });

  it.each(valid.map((vector) => [vector.name, vector] as const))(
    'acepta %s con su identificador',
    (_name, vector) => {
      const result = validateStrategyDefinition(vector.definition);
      expect(result).toMatchObject({ ok: true, version_id: vector.version_id });
      expect(strategyDefinitionSchema.safeParse(vector.definition).success).toBe(true);
    },
  );

  it.each(invalid.map((vector) => [vector.name, vector] as const))(
    'rechaza %s con sus errores',
    (_name, vector) => {
      const result = validateStrategyDefinition(vector.input);
      expect(result.ok).toBe(false);
      const errors = result.ok ? [] : result.errors;
      expect(errors.map(({ code, path }) => ({ code, path }))).toEqual(vector.errors);
      for (const item of errors) {
        expect(item.message.length).toBeGreaterThan(0);
      }
      const parsed = strategyDefinitionSchema.safeParse(vector.input);
      expect(parsed.success).toBe(false);
      const issues = (parsed.error?.issues ?? []).map(
        (issue) => `${issue.message.split(':')[0] ?? ''} ${JSON.stringify(issue.path)}`,
      );
      expect(new Set(issues).size).toBe(issues.length);
    },
  );

  it('cubren cada código de la lista cerrada', () => {
    const covered = new Set(invalid.flatMap((vector) => vector.errors.map((item) => item.code)));
    expect([...STRATEGY_DEFINITION_ERROR_CODES].filter((code) => !covered.has(code))).toEqual([]);
  });
});

describe('el esquema runtime con la forma mal', () => {
  const byName = (name: string): StrategyDefinition => {
    const vector = valid.find((item) => item.name === name);
    if (vector === undefined) {
      throw new TypeError(`Falta el vector ${name}.`);
    }
    return structuredClone(vector.definition);
  };
  const withConstant = (name: string, indicator: 'hour_utc' | 'rsi' | 'weekday_utc') => {
    const definition = byName(name) as unknown as {
      entry: { groups: { left: number; right: { kind: string; value?: string } }[][] };
      indicators: { indicator: string }[];
    };
    if (indicator === 'weekday_utc') {
      definition.indicators[0] = { indicator: 'weekday_utc' };
    }
    const index = definition.indicators.findIndex((item) => item.indicator === indicator);
    const condition = definition.entry.groups[0]?.find(
      (item) => item.left === index && item.right.kind === 'constant',
    );
    if (condition === undefined) {
      throw new TypeError(`${name} no compara ${indicator} con una constante.`);
    }
    condition.right.value = '5m';
    return definition;
  };

  // Un decimal que no lo es donde las reglas entre campos lo comparan con un entero (ADR-0022 §9;
  // contratos de dominio, «Errores»: esas reglas solo se comprueban con la forma correcta).
  it.each([
    [
      'un stop loss',
      () => ({
        ...byName('multup-r100-ticks'),
        contract: { ...byName('multup-r100-ticks').contract, stop_loss: '5m' },
      }),
    ],
    [
      'una caída máxima',
      () => ({
        ...byName('multup-r100-ticks'),
        position: { ...byName('multup-r100-ticks').position, max_drawdown_percent: '5m' },
      }),
    ],
    ['una constante de rsi', () => withConstant('multup-r100-ticks', 'rsi')],
    ['una constante de hour_utc', () => withConstant('put-oro-ticks-5-minutos', 'hour_utc')],
    ['una constante de weekday_utc', () => withConstant('put-oro-ticks-5-minutos', 'weekday_utc')],
  ] as const)('rechaza %s que no es un decimal, sin lanzar', (_name, build) => {
    const input: unknown = build();
    const validation = validateStrategyDefinition(input);
    expect(validation.ok).toBe(false);
    const parsed = strategyDefinitionSchema.safeParse(input);
    expect(parsed.success).toBe(false);
    // Solo los errores de forma, en las mismas rutas que da `validateStrategyDefinition`.
    expect((parsed.error?.issues ?? []).map((issue) => issue.code)).not.toContain('custom');
    expect((parsed.error?.issues ?? []).map((issue) => issue.path)).toEqual(
      validation.ok ? [] : validation.errors.map((item) => item.path),
    );
  });

  it('con un error de forma no da además el de una regla entre campos', () => {
    const base = byName('multup-r100-ticks');
    // Un carácter de control en la descripción y un stop loss que no es menor que la apuesta.
    const input = {
      ...base,
      contract: { ...base.contract, stop_loss: '15' },
      description: 'a\u0001b',
    };
    const parsed = strategyDefinitionSchema.safeParse(input);
    expect(parsed.success).toBe(false);
    expect((parsed.error?.issues ?? []).map(({ code, path }) => ({ code, path }))).toEqual([
      { code: 'invalid_format', path: ['description'] },
    ]);
  });
});

describe('identidad de una versión', () => {
  const [first] = valid;
  if (first === undefined) {
    throw new TypeError('Faltan los vectores válidos.');
  }

  it('es el hash del JCS: no depende del orden de los campos', () => {
    const reordered = Object.fromEntries(Object.entries(first.definition).reverse());
    expect(deriveStrategyVersionId(reordered as StrategyDefinition)).toBe(first.version_id);
  });

  it('cambia con cualquier campo, también la descripción', () => {
    const changed = { ...first.definition, description: `${first.definition.description} ` };
    const result = validateStrategyDefinition(changed);
    expect(result.ok).toBe(true);
    expect(result.ok && result.version_id).not.toBe(first.version_id);
  });

  it('no modifica la definición que recibe', () => {
    const input = structuredClone(first.definition);
    validateStrategyDefinition(input);
    expect(input).toEqual(first.definition);
  });
});
