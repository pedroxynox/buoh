import { usernameSchema, type LinkPurpose } from '@buoh/contracts';

import { AccountCommandError } from './accounts/errors.js';
import type { AccountCommandService } from './accounts/service.js';
import { loadApiConfig, type ApiConfig } from './config.js';
import { ApiConfigError } from './environment.js';
import { errorName } from './log.js';
import { isPostgresUnavailable } from './postgres/errors.js';
import type { MigrationState } from './readiness.js';
import type { ResearchCommandService } from './research/service.js';

/**
 * Lo que abre la orden con su configuración: el estado de las migraciones, el servicio de las
 * cuentas y el de la credencial del motor.
 */
export interface AccountCommandDeps {
  readonly open: (config: ApiConfig) => {
    readonly migrationState: () => Promise<MigrationState>;
    readonly service: AccountCommandService;
    readonly research: ResearchCommandService;
    readonly close: () => Promise<void>;
  };
}

export interface AccountCommandResult {
  readonly exitCode: 0 | 1 | 2;
  readonly stdout: string;
  readonly stderr: string;
}

const USAGE =
  'Uso: cuenta alta <usuario> | cuenta restablecer <usuario> | cuenta cerrar-sesiones <usuario> | cuenta motor crear <usuario> | cuenta motor revocar <usuario>. El usuario tiene de 3 a 32 caracteres: minúsculas sin acentos, cifras, - y _.';

/**
 * Lo que pide cada orden: un enlace de alta o de restablecimiento, cerrar las sesiones, o crear o
 * anular la credencial del motor de investigación (ADR-0023 §5).
 */
type AccountAction =
  | { readonly kind: 'link'; readonly purpose: LinkPurpose }
  | { readonly kind: 'close-sessions' }
  | { readonly kind: 'research-create' }
  | { readonly kind: 'research-revoke' };

/** La orden y su usuario, o `null` si no es una de las de `USAGE`. */
function parseAction(
  args: readonly string[],
): { readonly action: AccountAction; readonly username: string | undefined } | null {
  const [command, ...rest] = args;
  if (command === 'motor') {
    const [verb, username, ...extra] = rest;
    if (extra.length > 0) {
      return null;
    }
    if (verb === 'crear') {
      return { action: { kind: 'research-create' }, username };
    }
    if (verb === 'revocar') {
      return { action: { kind: 'research-revoke' }, username };
    }
    return null;
  }
  const [username, ...extra] = rest;
  if (extra.length > 0) {
    return null;
  }
  if (command === 'alta') {
    return { action: { kind: 'link', purpose: 'enrollment' }, username };
  }
  if (command === 'restablecer') {
    return { action: { kind: 'link', purpose: 'reset' }, username };
  }
  if (command === 'cerrar-sesiones') {
    return { action: { kind: 'close-sessions' }, username };
  }
  return null;
}

/** El comienzo del mensaje de un fallo de cada orden. */
function failurePrefix(action: AccountAction): string {
  switch (action.kind) {
    case 'close-sessions':
      return 'No se cerraron las sesiones';
    case 'research-create':
      return 'No se creó la credencial del motor';
    case 'research-revoke':
      return 'No se anuló la credencial del motor';
    case 'link':
      return 'No se creó el enlace';
  }
}

/** Cuántas sesiones cerró `cerrar-sesiones`, para quien la ejecuta. */
function closedSessionsMessage(username: string, closed: number): string {
  if (closed === 0) {
    return `La cuenta «${username}» no tenía sesiones abiertas.`;
  }
  if (closed === 1) {
    return `Se cerró 1 sesión de la cuenta «${username}».`;
  }
  return `Se cerraron ${String(closed)} sesiones de la cuenta «${username}».`;
}

/** El motivo de un fallo, para quien ejecuta la orden: un código, nunca el mensaje del error. */
function failureMessage(error: unknown, username: string): string {
  if (error instanceof AccountCommandError) {
    switch (error.code) {
      case 'account_already_enrolled':
        return `la cuenta «${username}» ya está dada de alta. Para una contraseña o un código nuevos: cuenta restablecer ${username} (account_already_enrolled)`;
      case 'enrolled_account_exists':
        return 'en production ya hay una cuenta dada de alta, y no se crea otra (enrolled_account_exists)';
      case 'account_not_found':
        return `no existe la cuenta «${username}» (account_not_found)`;
      case 'account_not_enrolled':
        return `la cuenta «${username}» todavía no está dada de alta. Para darla de alta: cuenta alta ${username} (account_not_enrolled)`;
      case 'no_research_credential':
        return `la cuenta «${username}» no tiene una credencial del motor sin anular (no_research_credential)`;
    }
  }
  if (isPostgresUnavailable(error)) {
    return `PostgreSQL no respondió (${errorName(error)})`;
  }
  const code: unknown = error instanceof Error ? (error as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/u.test(code)) {
    return `PostgreSQL rechazó la orden (${code})`;
  }
  return `error inesperado (${errorName(error)})`;
}

/**
 * La orden `cuenta` (ADR-0019 §2 y §3), que el propietario ejecuta en la consola de `buoh-api`, con
 * el entorno del servicio:
 * - `alta <usuario>` crea el enlace de alta: la cuenta, sin credencial, si no existe;
 * - `restablecer <usuario>` crea el enlace para poner una contraseña y un código nuevos;
 * - `cerrar-sesiones <usuario>` cierra todas las sesiones abiertas de la cuenta;
 * - `motor crear <usuario>` crea la credencial del motor de investigación de una cuenta dada de alta
 *   y anula la anterior (ADR-0023 §5);
 * - `motor revocar <usuario>` anula la credencial del motor de la cuenta.
 *
 * Cada enlace vale 15 minutos y una sola vez, y anula el anterior de la cuenta. Su dirección, con el
 * token, solo sale aquí, en stdout, en su propia línea, como el token del motor, que no vence. Salida
 * 0: el enlace, cuántas sesiones se cerraron, el token o la anulación; 1: no se pudo, con el motivo y
 * su código en stderr; 2: un uso o una configuración que no valen, sin abrir la base.
 */
export async function accountCommand(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  deps: AccountCommandDeps,
): Promise<AccountCommandResult> {
  // `pnpm --filter @buoh/api run cuenta -- alta <usuario>` pasa el `--` al script: se quita uno, y
  // solo delante.
  const parsed = parseAction(argv[0] === '--' ? argv.slice(1) : argv);
  if (parsed?.username === undefined || !usernameSchema.safeParse(parsed.username).success) {
    return { exitCode: 2, stdout: '', stderr: `${USAGE}\n` };
  }
  const { action, username } = parsed;
  let config: ApiConfig;
  try {
    config = loadApiConfig(env);
  } catch (error) {
    if (error instanceof ApiConfigError) {
      return { exitCode: 2, stdout: '', stderr: `${error.message}\n` };
    }
    throw error;
  }
  const prefix = failurePrefix(action);
  const failed = (message: string): AccountCommandResult => ({
    exitCode: 1,
    stdout: '',
    stderr: `${prefix}: ${message}.\n`,
  });
  const opened = deps.open(config);
  try {
    const state = await opened.migrationState();
    if (state === 'migrations_pending') {
      return failed(
        'faltan las migraciones de la API; buoh-operaciones las aplica cada 5 minutos (not_ready)',
      );
    }
    if (state === 'migration_changed') {
      return failed(
        'una migración aplicada de la API no coincide con la de esta versión (migration_changed)',
      );
    }
    if (action.kind === 'close-sessions') {
      const closed = await opened.service.closeSessions({ username });
      return { exitCode: 0, stdout: `${closedSessionsMessage(username, closed)}\n`, stderr: '' };
    }
    if (action.kind === 'research-create') {
      const { token, replaced, accountId } = await opened.research.createCredential({ username });
      // El identificador de la cuenta no es secreto: preparar.sh lo pide para la configuración del
      // motor (PR 5d2 de ADR-0023 §14).
      const description = `Credencial del motor de investigación de la cuenta «${username}», con el identificador ${accountId}. Se muestra solo esta vez: pégala en el VPS y no la guardes en ningún otro sitio.${replaced ? ' La anterior dejó de valer.' : ''}`;
      return { exitCode: 0, stdout: `${description}\n${token}\n`, stderr: '' };
    }
    if (action.kind === 'research-revoke') {
      if (!(await opened.research.revokeCredential({ username }))) {
        throw new AccountCommandError('no_research_credential');
      }
      return {
        exitCode: 0,
        stdout: `Se anuló la credencial del motor de la cuenta «${username}».\n`,
        stderr: '',
      };
    }
    const link = await opened.service.createLink({ username, purpose: action.purpose });
    const description =
      action.purpose === 'enrollment'
        ? `Enlace de alta de la cuenta «${username}», de un solo uso, válido hasta ${link.expiresAtUtc}:`
        : `Enlace de restablecimiento de la cuenta «${username}», de un solo uso, válido hasta ${link.expiresAtUtc}. Al usarlo, la contraseña y el código actuales dejan de valer:`;
    return { exitCode: 0, stdout: `${description}\n${link.url}\n`, stderr: '' };
  } catch (error) {
    return failed(failureMessage(error, username));
  } finally {
    await opened.close().catch(() => undefined);
  }
}
