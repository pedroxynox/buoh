import { describe, expect, it } from 'vitest';

import { accountCommand, type AccountCommandDeps } from '../src/account-command.js';
import { AccountCommandError } from '../src/accounts/errors.js';
import type { AccountCommandService } from '../src/accounts/service.js';
import type { MigrationState } from '../src/readiness.js';
import type { ResearchCommandService } from '../src/research/service.js';
import { useDeterminismGuards } from './support.js';

// La orden `cuenta` (ADR-0019 §3): sus usos, su salida para quien la ejecuta en la consola de
// Render, y sus errores con un código, nunca con el mensaje de PostgreSQL.
useDeterminismGuards();

const KEY = (byte: number) => Buffer.alloc(32, byte).toString('base64');
const ENV = {
  BUOH_DEPLOYMENT_ENVIRONMENT: 'test',
  BUOH_API_ORIGIN: 'https://buoh.test',
  BUOH_API_PASSWORD_PEPPER: KEY(1),
  BUOH_API_TOTP_KEY: KEY(2),
  BUOH_API_TOKEN_KEY: KEY(3),
  BUOH_POSTGRES_PASSWORD: 'contraseña-de-la-prueba',
};
const URL_WITH_TOKEN = 'https://buoh.test/enlace/#AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const ACCOUNT = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const RESEARCH_TOKEN = 'buoh_motor_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const USAGE =
  'Uso: cuenta alta <usuario> | cuenta restablecer <usuario> | cuenta cerrar-sesiones <usuario> | cuenta motor crear <usuario> | cuenta motor revocar <usuario>. El usuario tiene de 3 a 32 caracteres: minúsculas sin acentos, cifras, - y _.\n';

function deps(behavior: {
  readonly state?: MigrationState | Error;
  readonly createLink?: AccountCommandService['createLink'];
  readonly closeSessions?: AccountCommandService['closeSessions'];
  readonly createCredential?: ResearchCommandService['createCredential'];
  readonly revokeCredential?: ResearchCommandService['revokeCredential'];
}) {
  const calls: unknown[] = [];
  let closed = 0;
  const value: AccountCommandDeps = {
    open: (config) => {
      calls.push({ origin: config.origin, user: config.postgres.user });
      return {
        migrationState: () =>
          behavior.state instanceof Error
            ? Promise.reject(behavior.state)
            : Promise.resolve(behavior.state ?? 'ready'),
        service: {
          createLink: (input) => {
            calls.push(input);
            return (
              behavior.createLink?.(input) ??
              Promise.resolve({
                purpose: input.purpose,
                username: input.username,
                url: URL_WITH_TOKEN,
                expiresAtUtc: '2026-11-03T12:15:00.000Z',
              })
            );
          },
          closeSessions: (input) => {
            calls.push({ closeSessions: input.username });
            return behavior.closeSessions?.(input) ?? Promise.resolve(0);
          },
        },
        research: {
          createCredential: (input) => {
            calls.push({ createCredential: input.username });
            return (
              behavior.createCredential?.(input) ??
              Promise.resolve({ token: RESEARCH_TOKEN, replaced: false, accountId: ACCOUNT })
            );
          },
          revokeCredential: (input) => {
            calls.push({ revokeCredential: input.username });
            return behavior.revokeCredential?.(input) ?? Promise.resolve(true);
          },
        },
        close: () => {
          closed += 1;
          return Promise.resolve();
        },
      };
    },
  };
  return { value, calls, closed: () => closed };
}

describe('accountCommand', () => {
  it('alta escribe el enlace de alta en su propia línea, y cierra la conexión', async () => {
    const fake = deps({});
    expect(await accountCommand(['alta', 'pedro'], ENV, fake.value)).toEqual({
      exitCode: 0,
      stdout: `Enlace de alta de la cuenta «pedro», de un solo uso, válido hasta 2026-11-03T12:15:00.000Z:\n${URL_WITH_TOKEN}\n`,
      stderr: '',
    });
    expect(fake.calls).toEqual([
      { origin: 'https://buoh.test', user: 'buoh' },
      { username: 'pedro', purpose: 'enrollment' },
    ]);
    expect(fake.closed()).toBe(1);
  });

  it('acepta el -- que pasa pnpm delante de los argumentos (pnpm --filter @buoh/api run cuenta -- alta …)', async () => {
    const fake = deps({});
    const result = await accountCommand(['--', 'alta', 'pedro'], ENV, fake.value);
    expect(result.exitCode).toBe(0);
    expect(fake.calls[1]).toEqual({ username: 'pedro', purpose: 'enrollment' });
    // Solo uno, y solo delante.
    for (const args of [
      ['--', '--', 'alta', 'pedro'],
      ['alta', '--', 'pedro'],
    ]) {
      expect((await accountCommand(args, ENV, deps({}).value)).exitCode, args.join(' ')).toBe(2);
    }
  });

  it('restablecer escribe el enlace de restablecimiento', async () => {
    const fake = deps({});
    const result = await accountCommand(['restablecer', 'pedro'], ENV, fake.value);
    expect(result).toEqual({
      exitCode: 0,
      stdout: `Enlace de restablecimiento de la cuenta «pedro», de un solo uso, válido hasta 2026-11-03T12:15:00.000Z. Al usarlo, la contraseña y el código actuales dejan de valer:\n${URL_WITH_TOKEN}\n`,
      stderr: '',
    });
    expect(fake.calls[1]).toEqual({ username: 'pedro', purpose: 'reset' });
  });

  it.each([
    [[]],
    [['alta']],
    [['alta', 'pedro', 'otra']],
    [['borrar', 'pedro']],
    [['cerrar-sesiones']],
    [['cerrar-sesiones', 'pedro', 'otra']],
    [['alta', 'Pedro']],
    [['alta', 'pé']],
    [['alta', 'p'.repeat(33)]],
    [['motor']],
    [['motor', 'pedro']],
    [['motor', 'crear']],
    [['motor', 'crear', 'pedro', 'otra']],
    [['motor', 'borrar', 'pedro']],
    [['motor', 'revocar', 'Pedro']],
    [['crear', 'pedro']],
  ])('%j sale con 2 y su uso, sin abrir la base', async (args) => {
    const fake = deps({});
    expect(await accountCommand(args, ENV, fake.value)).toEqual({
      exitCode: 2,
      stdout: '',
      stderr: USAGE,
    });
    expect(fake.calls).toEqual([]);
  });

  it('cerrar-sesiones cierra las sesiones y dice cuántas, con el singular y el plural', async () => {
    for (const [closed, message] of [
      [0, 'La cuenta «pedro» no tenía sesiones abiertas.'],
      [1, 'Se cerró 1 sesión de la cuenta «pedro».'],
      [3, 'Se cerraron 3 sesiones de la cuenta «pedro».'],
    ] as const) {
      const fake = deps({ closeSessions: () => Promise.resolve(closed) });
      expect(await accountCommand(['cerrar-sesiones', 'pedro'], ENV, fake.value)).toEqual({
        exitCode: 0,
        stdout: `${message}\n`,
        stderr: '',
      });
      expect(fake.calls).toEqual([
        { origin: 'https://buoh.test', user: 'buoh' },
        { closeSessions: 'pedro' },
      ]);
      expect(fake.closed()).toBe(1);
    }
  });

  it('motor crear escribe el token una sola vez, en su propia línea, y dice si anuló otra', async () => {
    for (const [replaced, extra] of [
      [false, ''],
      [true, ' La anterior dejó de valer.'],
    ] as const) {
      const fake = deps({
        createCredential: () =>
          Promise.resolve({ token: RESEARCH_TOKEN, replaced, accountId: ACCOUNT }),
      });
      expect(await accountCommand(['--', 'motor', 'crear', 'pedro'], ENV, fake.value)).toEqual({
        exitCode: 0,
        stdout: `Credencial del motor de investigación de la cuenta «pedro», con el identificador ${ACCOUNT}. Se muestra solo esta vez: pégala en el VPS y no la guardes en ningún otro sitio.${extra}\n${RESEARCH_TOKEN}\n`,
        stderr: '',
      });
      expect(fake.calls).toEqual([
        { origin: 'https://buoh.test', user: 'buoh' },
        { createCredential: 'pedro' },
      ]);
      expect(fake.closed()).toBe(1);
    }
  });

  it('motor revocar anula la credencial, y sin ninguna sale con 1 y lo explica', async () => {
    const fake = deps({});
    expect(await accountCommand(['motor', 'revocar', 'pedro'], ENV, fake.value)).toEqual({
      exitCode: 0,
      stdout: 'Se anuló la credencial del motor de la cuenta «pedro».\n',
      stderr: '',
    });
    expect(fake.calls[1]).toEqual({ revokeCredential: 'pedro' });
    const none = deps({ revokeCredential: () => Promise.resolve(false) });
    expect(await accountCommand(['motor', 'revocar', 'pedro'], ENV, none.value)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr:
        'No se anuló la credencial del motor: la cuenta «pedro» no tiene una credencial del motor sin anular (no_research_credential).\n',
    });
    expect(none.closed()).toBe(1);
  });

  it.each([
    [
      'crear',
      'account_not_found',
      'No se creó la credencial del motor: no existe la cuenta «pedro» (account_not_found).',
    ],
    [
      'crear',
      'account_not_enrolled',
      'No se creó la credencial del motor: la cuenta «pedro» todavía no está dada de alta. Para darla de alta: cuenta alta pedro (account_not_enrolled).',
    ],
    [
      'revocar',
      'account_not_found',
      'No se anuló la credencial del motor: no existe la cuenta «pedro» (account_not_found).',
    ],
  ] as const)('motor %s con %s sale con 1 y lo explica', async (verb, code, message) => {
    const fail = () => Promise.reject(new AccountCommandError(code));
    const fake = deps({ createCredential: fail, revokeCredential: fail });
    expect(await accountCommand(['motor', verb, 'pedro'], ENV, fake.value)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `${message}\n`,
    });
    expect(fake.closed()).toBe(1);
  });

  it('motor crear sin las migraciones de la API sale con 1 sin crear nada', async () => {
    const fake = deps({ state: 'migrations_pending' });
    const result = await accountCommand(['motor', 'crear', 'pedro'], ENV, fake.value);
    expect(result).toEqual({
      exitCode: 1,
      stdout: '',
      stderr:
        'No se creó la credencial del motor: faltan las migraciones de la API; buoh-operaciones las aplica cada 5 minutos (not_ready).\n',
    });
    expect(fake.calls).toHaveLength(1);
  });

  it('cerrar-sesiones de una cuenta que no existe sale con 1 y lo explica', async () => {
    const fake = deps({
      closeSessions: () => Promise.reject(new AccountCommandError('account_not_found')),
    });
    expect(await accountCommand(['cerrar-sesiones', 'pedro'], ENV, fake.value)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: 'No se cerraron las sesiones: no existe la cuenta «pedro» (account_not_found).\n',
    });
    expect(fake.closed()).toBe(1);
  });

  it('cerrar-sesiones sin las migraciones de la API sale con 1 sin tocar las sesiones', async () => {
    const fake = deps({ state: 'migrations_pending' });
    const result = await accountCommand(['cerrar-sesiones', 'pedro'], ENV, fake.value);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe(
      'No se cerraron las sesiones: faltan las migraciones de la API; buoh-operaciones las aplica cada 5 minutos (not_ready).\n',
    );
    expect(fake.calls).toHaveLength(1);
  });

  it('una configuración inválida sale con 2 y los nombres de las variables, nunca sus valores', async () => {
    const fake = deps({});
    const result = await accountCommand(
      ['alta', 'pedro'],
      { ...ENV, BUOH_API_TOKEN_KEY: 'valor-secreto-9c1d', BUOH_API_ORIGIN: undefined },
      fake.value,
    );
    expect(result).toEqual({
      exitCode: 2,
      stdout: '',
      stderr: 'Configuración inválida o ausente: BUOH_API_ORIGIN, BUOH_API_TOKEN_KEY.\n',
    });
    expect(fake.calls).toEqual([]);
  });

  it.each([
    [
      'account_already_enrolled',
      'alta',
      'No se creó el enlace: la cuenta «pedro» ya está dada de alta. Para una contraseña o un código nuevos: cuenta restablecer pedro (account_already_enrolled).',
    ],
    [
      'enrolled_account_exists',
      'alta',
      'No se creó el enlace: en production ya hay una cuenta dada de alta, y no se crea otra (enrolled_account_exists).',
    ],
    [
      'account_not_found',
      'restablecer',
      'No se creó el enlace: no existe la cuenta «pedro» (account_not_found).',
    ],
    [
      'account_not_enrolled',
      'restablecer',
      'No se creó el enlace: la cuenta «pedro» todavía no está dada de alta. Para darla de alta: cuenta alta pedro (account_not_enrolled).',
    ],
  ] as const)('%s sale con 1 y lo explica', async (code, command, message) => {
    const fake = deps({ createLink: () => Promise.reject(new AccountCommandError(code)) });
    expect(await accountCommand([command, 'pedro'], ENV, fake.value)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: `${message}\n`,
    });
    expect(fake.closed()).toBe(1);
  });

  it('sin las migraciones de la API, o con una cambiada, sale con 1 sin crear nada', async () => {
    for (const [state, message] of [
      [
        'migrations_pending',
        'No se creó el enlace: faltan las migraciones de la API; buoh-operaciones las aplica cada 5 minutos (not_ready).',
      ],
      [
        'migration_changed',
        'No se creó el enlace: una migración aplicada de la API no coincide con la de esta versión (migration_changed).',
      ],
    ] as const) {
      const fake = deps({ state });
      expect(await accountCommand(['alta', 'pedro'], ENV, fake.value)).toEqual({
        exitCode: 1,
        stdout: '',
        stderr: `${message}\n`,
      });
      expect(fake.calls).toHaveLength(1);
    }
  });

  it('un error de PostgreSQL sale con su código, nunca con su mensaje', async () => {
    const leaky = (code: string) =>
      Object.assign(
        new Error(`password authentication failed for user "buoh_api" at dpg-1 (${code})`),
        {
          code,
        },
      );
    const down = deps({ state: leaky('28P01') });
    expect(await accountCommand(['alta', 'pedro'], ENV, down.value)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: 'No se creó el enlace: PostgreSQL no respondió (28P01).\n',
    });
    const denied = deps({ createLink: () => Promise.reject(leaky('42501')) });
    expect(await accountCommand(['alta', 'pedro'], ENV, denied.value)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: 'No se creó el enlace: PostgreSQL rechazó la orden (42501).\n',
    });
    const other = deps({ createLink: () => Promise.reject(new TypeError('dpg-1 secreto')) });
    expect(await accountCommand(['alta', 'pedro'], ENV, other.value)).toEqual({
      exitCode: 1,
      stdout: '',
      stderr: 'No se creó el enlace: error inesperado (TypeError).\n',
    });
    expect(down.closed() + denied.closed() + other.closed()).toBe(3);
  });
});
