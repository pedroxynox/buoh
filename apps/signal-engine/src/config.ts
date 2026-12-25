import pg from 'pg';
import { z } from 'zod';

/**
 * La configuración de `buoh-senales` (ADR-0026 §1 y §10; precisión del PR 3b2 de su §13), por
 * variables de entorno `BUOH_*`: el entorno, PostgreSQL y el almacenamiento S3-compatible (R2 en
 * producción), y nada más. No tiene la dirección de Deriv ni de ningún bróker, porque el motor no
 * se conecta con ninguno. En `production`, la conexión a PostgreSQL va cifrada (`require` o
 * `verify-full`, ADR-0018 §9) y el almacenamiento, por HTTPS. Los secretos solo llegan por entorno,
 * y un error nombra las variables, nunca sus valores.
 */

export const SIGNALS_ENVIRONMENTS = ['development', 'test', 'production'] as const;
export type SignalsEnvironment = (typeof SIGNALS_ENVIRONMENTS)[number];

/** `disable`, sin TLS; `require`, con TLS y sin verificar el certificado; `verify-full`, verificado. */
export const POSTGRES_SSL_MODES = ['disable', 'require', 'verify-full'] as const;
export type PostgresSslMode = (typeof POSTGRES_SSL_MODES)[number];

export interface SignalsConfig {
  readonly environment: SignalsEnvironment;
  readonly postgres: {
    readonly database: string;
    readonly host: string;
    readonly password: string;
    readonly port: number;
    readonly sslMode: PostgresSslMode;
    readonly user: string;
  };
  readonly s3: {
    readonly accessKeyId: string;
    readonly bucket: string;
    readonly endpoint: string;
    readonly region: string;
    readonly secretAccessKey: string;
  };
}

/** Una configuración inválida: los nombres de las variables rechazadas, en orden, sin sus valores. */
export class SignalsConfigError extends Error {
  readonly variables: readonly string[];

  constructor(variables: readonly string[]) {
    super(`Configuración inválida: ${variables.join(', ')}.`);
    this.name = 'SignalsConfigError';
    this.variables = variables;
  }
}

const nonEmpty = z.string().min(1);
const PORT_PATTERN = /^[1-9]\d{0,4}$/u;

const environmentSchema = z.object({
  BUOH_DEPLOYMENT_ENVIRONMENT: z.enum(SIGNALS_ENVIRONMENTS),
  BUOH_POSTGRES_DB: nonEmpty.default('buoh'),
  BUOH_POSTGRES_HOST: nonEmpty.default('127.0.0.1'),
  BUOH_POSTGRES_PASSWORD: nonEmpty,
  BUOH_POSTGRES_PORT: z
    .string()
    .regex(PORT_PATTERN)
    .refine((value) => Number(value) <= 65_535)
    .optional(),
  BUOH_POSTGRES_SSLMODE: z.enum(POSTGRES_SSL_MODES).optional(),
  BUOH_POSTGRES_USER: nonEmpty.default('buoh'),
  BUOH_S3_ACCESS_KEY_ID: nonEmpty,
  BUOH_S3_BUCKET: z
    .string()
    .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u)
    .default('buoh-local'),
  BUOH_S3_ENDPOINT: z.url().default('http://127.0.0.1:8333'),
  BUOH_S3_REGION: nonEmpty.default('us-east-1'),
  BUOH_S3_SECRET_ACCESS_KEY: nonEmpty,
});

/**
 * Lee la configuración de `env`. Fuera de `production`, los valores por defecto son los de los
 * servicios locales (`infra/.env.example`), sin cifrado; en `production`, `BUOH_POSTGRES_SSLMODE`
 * es obligatoria y no admite `disable`, y `BUOH_S3_ENDPOINT` y `BUOH_S3_BUCKET` son obligatorias, el
 * primero con `https:`. Lanza `SignalsConfigError` con todas las variables rechazadas.
 */
export function loadSignalsConfig(
  env: Readonly<Record<string, string | undefined>>,
): SignalsConfig {
  const parsed = environmentSchema.safeParse(env);
  const rejected = new Set(
    parsed.success ? [] : parsed.error.issues.map((issue) => String(issue.path[0])),
  );
  if (env['BUOH_DEPLOYMENT_ENVIRONMENT'] === 'production') {
    const sslMode = env['BUOH_POSTGRES_SSLMODE'];
    if (sslMode === undefined || sslMode === 'disable') {
      rejected.add('BUOH_POSTGRES_SSLMODE');
    }
    if (env['BUOH_S3_ENDPOINT']?.startsWith('https://') !== true) {
      rejected.add('BUOH_S3_ENDPOINT');
    }
    if (env['BUOH_S3_BUCKET'] === undefined) {
      rejected.add('BUOH_S3_BUCKET');
    }
  }
  if (!parsed.success || rejected.size > 0) {
    throw new SignalsConfigError([...rejected].sort());
  }
  const value = parsed.data;
  return {
    environment: value.BUOH_DEPLOYMENT_ENVIRONMENT,
    postgres: {
      database: value.BUOH_POSTGRES_DB,
      host: value.BUOH_POSTGRES_HOST,
      password: value.BUOH_POSTGRES_PASSWORD,
      port: value.BUOH_POSTGRES_PORT === undefined ? 5432 : Number(value.BUOH_POSTGRES_PORT),
      sslMode: value.BUOH_POSTGRES_SSLMODE ?? 'disable',
      user: value.BUOH_POSTGRES_USER,
    },
    s3: {
      accessKeyId: value.BUOH_S3_ACCESS_KEY_ID,
      bucket: value.BUOH_S3_BUCKET,
      endpoint: value.BUOH_S3_ENDPOINT,
      region: value.BUOH_S3_REGION,
      secretAccessKey: value.BUOH_S3_SECRET_ACCESS_KEY,
    },
  };
}

/**
 * La opción `ssl` de `pg` de cada modo, siempre explícita, como en la API y el worker: sin ella,
 * `pg` leería `PGSSLMODE`. Con `require` o `verify-full`, `pg` falla si el servidor no admite TLS.
 */
export function postgresSslOption(mode: PostgresSslMode): {
  readonly ssl: boolean | { readonly rejectUnauthorized: false };
} {
  switch (mode) {
    case 'disable':
      return { ssl: false };
    case 'require':
      return { ssl: { rejectUnauthorized: false } };
    case 'verify-full':
      return { ssl: true };
  }
}

/**
 * Las opciones de cada conexión del motor: su cifrado, sin esquema propio en el `search_path`,
 * porque cada consulta nombra el suyo, y los plazos de la API: una conexión 5 s, una consulta 10 s
 * y una transacción parada 30 s.
 */
export function connectionOptions(config: SignalsConfig['postgres']): pg.ClientConfig {
  return {
    ...postgresSslOption(config.sslMode),
    connectionTimeoutMillis: 5000,
    database: config.database,
    host: config.host,
    idle_in_transaction_session_timeout: 30_000,
    options: '-c search_path=pg_catalog',
    password: config.password,
    port: config.port,
    statement_timeout: 10_000,
    user: config.user,
  };
}

/** El pool del motor: como mucho 3 conexiones, más la del bloqueo, que va aparte. */
export function createSignalsPool(config: SignalsConfig['postgres']): pg.Pool {
  return new pg.Pool({ ...connectionOptions(config), max: 3 });
}
