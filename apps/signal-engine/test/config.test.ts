import { describe, expect, it } from 'vitest';

import {
  connectionOptions,
  createSignalsPool,
  loadSignalsConfig,
  postgresSslOption,
  SignalsConfigError,
} from '../src/servicio.js';

/**
 * La configuración de `buoh-senales` (ADR-0026 §1 y §10; PR 3b2 de su §13): solo PostgreSQL y el
 * almacenamiento S3-compatible, cifrado en `production` (`require` o `verify-full`, ADR-0018 §9), y
 * errores que nombran las variables, nunca sus valores.
 */

const SECRET = 'contraseña-sintética-5d02a1';
const KEY = 'clave-sintética-71c4';

function rejected(env: Record<string, string | undefined>): readonly string[] {
  try {
    loadSignalsConfig(env);
  } catch (error) {
    if (error instanceof SignalsConfigError) {
      expect(error.message).not.toContain(SECRET);
      expect(error.message).not.toContain(KEY);
      return error.variables;
    }
    throw error;
  }
  throw new Error('La configuración no se rechazó.');
}

const PRODUCTION = {
  BUOH_DEPLOYMENT_ENVIRONMENT: 'production',
  BUOH_POSTGRES_DB: 'buoh',
  BUOH_POSTGRES_HOST: '127.0.0.1',
  BUOH_POSTGRES_PASSWORD: SECRET,
  BUOH_POSTGRES_PORT: '5432',
  BUOH_POSTGRES_SSLMODE: 'require',
  BUOH_POSTGRES_USER: 'buoh_senales',
  BUOH_S3_ACCESS_KEY_ID: KEY,
  BUOH_S3_BUCKET: 'buoh-captura',
  BUOH_S3_ENDPOINT: 'https://cuenta.r2.example',
  BUOH_S3_REGION: 'auto',
  BUOH_S3_SECRET_ACCESS_KEY: KEY,
};

describe('loadSignalsConfig', () => {
  it('en production toma cada valor de su variable, y solo tiene el entorno, PostgreSQL y el almacenamiento', () => {
    const config = loadSignalsConfig(PRODUCTION);
    expect(Object.keys(config).sort()).toEqual(['environment', 'postgres', 's3']);
    expect(config).toEqual({
      environment: 'production',
      postgres: {
        database: 'buoh',
        host: '127.0.0.1',
        password: SECRET,
        port: 5432,
        sslMode: 'require',
        user: 'buoh_senales',
      },
      s3: {
        accessKeyId: KEY,
        bucket: 'buoh-captura',
        endpoint: 'https://cuenta.r2.example',
        region: 'auto',
        secretAccessKey: KEY,
      },
    });
    // Ninguna otra variable entra, como la dirección de Deriv.
    expect(
      loadSignalsConfig({ ...PRODUCTION, BUOH_DERIV_WS_URL: 'wss://ws.example/websockets/v3' }),
    ).toEqual(config);
  });

  it('en production exige el cifrado, un almacenamiento por HTTPS y su bucket', () => {
    expect(rejected({ ...PRODUCTION, BUOH_POSTGRES_SSLMODE: undefined })).toEqual([
      'BUOH_POSTGRES_SSLMODE',
    ]);
    expect(rejected({ ...PRODUCTION, BUOH_POSTGRES_SSLMODE: 'disable' })).toEqual([
      'BUOH_POSTGRES_SSLMODE',
    ]);
    expect(
      loadSignalsConfig({ ...PRODUCTION, BUOH_POSTGRES_SSLMODE: 'verify-full' }).postgres.sslMode,
    ).toBe('verify-full');
    expect(rejected({ ...PRODUCTION, BUOH_S3_ENDPOINT: 'http://cuenta.r2.example' })).toEqual([
      'BUOH_S3_ENDPOINT',
    ]);
    expect(
      rejected({ ...PRODUCTION, BUOH_S3_ENDPOINT: undefined, BUOH_S3_BUCKET: undefined }),
    ).toEqual(['BUOH_S3_BUCKET', 'BUOH_S3_ENDPOINT']);
  });

  it('fuera de production usa los servicios locales, sin cifrado, y rechaza staging, un cifrado desconocido y la falta de secretos', () => {
    const local = loadSignalsConfig({
      BUOH_DEPLOYMENT_ENVIRONMENT: 'test',
      BUOH_POSTGRES_PASSWORD: SECRET,
      BUOH_S3_ACCESS_KEY_ID: KEY,
      BUOH_S3_SECRET_ACCESS_KEY: KEY,
    });
    expect(local.postgres).toMatchObject({ host: '127.0.0.1', port: 5432, sslMode: 'disable' });
    expect(local.s3).toMatchObject({ bucket: 'buoh-local', endpoint: 'http://127.0.0.1:8333' });
    expect(rejected({ ...PRODUCTION, BUOH_DEPLOYMENT_ENVIRONMENT: 'staging' })).toEqual([
      'BUOH_DEPLOYMENT_ENVIRONMENT',
    ]);
    expect(rejected({ ...PRODUCTION, BUOH_POSTGRES_SSLMODE: 'prefer' })).toEqual([
      'BUOH_POSTGRES_SSLMODE',
    ]);
    expect(rejected({ BUOH_DEPLOYMENT_ENVIRONMENT: 'test' })).toEqual([
      'BUOH_POSTGRES_PASSWORD',
      'BUOH_S3_ACCESS_KEY_ID',
      'BUOH_S3_SECRET_ACCESS_KEY',
    ]);
  });
});

describe('las conexiones del motor', () => {
  it('con require cifran sin verificar, sin esquema propio y con los plazos de la API', async () => {
    const config = loadSignalsConfig(PRODUCTION);
    expect(postgresSslOption('disable')).toEqual({ ssl: false });
    expect(postgresSslOption('require')).toEqual({ ssl: { rejectUnauthorized: false } });
    expect(postgresSslOption('verify-full')).toEqual({ ssl: true });
    expect(connectionOptions(config.postgres)).toMatchObject({
      connectionTimeoutMillis: 5000,
      idle_in_transaction_session_timeout: 30_000,
      options: '-c search_path=pg_catalog',
      ssl: { rejectUnauthorized: false },
      statement_timeout: 10_000,
      user: 'buoh_senales',
    });
    const pool = createSignalsPool(config.postgres);
    try {
      expect(pool.options).toMatchObject({ max: 3, ssl: { rejectUnauthorized: false } });
    } finally {
      await pool.end();
    }
  });
});
