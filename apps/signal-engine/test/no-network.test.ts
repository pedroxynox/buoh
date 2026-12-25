import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { beforeAll, describe, expect, it } from 'vitest';

// El motor no abre ninguna conexión con Deriv ni con un bróker (ADR-0026 §1; `F2-SHADOW-001`): no
// trae ningún cliente de WebSocket ni de bróker. Se prueba sobre el JavaScript compilado, como en
// `apps/backtest`: un proceso de Node aparte, con un entorno vacío, importa el paquete por su nombre
// con un gancho de resolución que anota la URL de cada módulo. Que el gancho ve los módulos de Node
// lo demuestra `node:crypto`, que el paquete sí carga para los hashes. El núcleo no carga tampoco
// PostgreSQL ni R2. Los trae el servicio, en su propia ruta (`@buoh/signal-engine/servicio`, PR 3b1),
// que tampoco carga ningún cliente de WebSocket ni de bróker, ni `node:child_process`; ni su entrada
// (`dist/cli/senales.js`, PR 3b2), que sin configuración sale con 2 sin abrir ninguna conexión.

const PACKAGE_ROOT = resolve(import.meta.dirname, '..');
const ENTRY = resolve(PACKAGE_ROOT, 'dist/index.js');
const SERVICE_ENTRY = resolve(PACKAGE_ROOT, 'dist/servicio.js');
const CLI_ENTRY = resolve(PACKAGE_ROOT, 'dist/cli/senales.js');

const PROBE = `
import { registerHooks } from 'node:module';
const urls = new Set();
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    urls.add(resolved.url);
    return resolved;
  },
});
await import(process.argv[1]);
process.stdout.write(JSON.stringify([...urls]));
`;

/** Los módulos de red y de procesos, y los clientes, por su URL. */
const NETWORK = [
  'node:child_process',
  'node:dgram',
  'node:dns',
  'node:http',
  'node:http2',
  'node:https',
  'node:net',
  'node:tls',
];
const CLIENTS = /\/node_modules\/(@aws-sdk|fflate|pg|undici|ws)\//u;

/** Las URL de los módulos que carga importar `specifier` en un proceso aparte, y su salida. */
function run(specifier: string): {
  status: number | null;
  stderr: string;
  urls: readonly string[];
} {
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', PROBE, specifier], {
    cwd: PACKAGE_ROOT,
    encoding: 'utf8',
    env: {},
    timeout: 60_000,
  });
  return {
    status: child.status,
    stderr: child.stderr,
    urls: child.stdout === '' ? [] : (JSON.parse(child.stdout) as string[]),
  };
}

function loadedBy(specifier: string): readonly string[] {
  const result = run(specifier);
  expect(result.status, result.stderr).toBe(0);
  return result.urls;
}

describe('@buoh/signal-engine sin red (ADR-0026 §1)', () => {
  let urls: readonly string[];

  beforeAll(() => {
    expect(existsSync(ENTRY), 'ejecuta antes pnpm run build').toBe(true);
    urls = loadedBy('@buoh/signal-engine');
  }, 120_000);

  it('importarlo no carga ningún módulo de red ni de procesos, ni ningún cliente', () => {
    expect(urls).toContain(pathToFileURL(ENTRY).href);
    expect(urls).toContain('node:crypto');
    const loaded = urls
      .map((url) => (url.startsWith('node:') ? url : CLIENTS.exec(url)?.[1]))
      .filter(
        (item) => item !== undefined && (NETWORK.includes(item) || !item.startsWith('node:')),
      );
    expect(loaded).toEqual([]);
  });

  it('solo depende de los paquetes de buoh, del cliente de PostgreSQL y de zod', () => {
    const manifest = JSON.parse(readFileSync(resolve(PACKAGE_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    expect(
      Object.keys(manifest.dependencies ?? {}).filter((name) => !name.startsWith('@buoh/')),
    ).toEqual(['pg', 'zod']);
  });
});

describe('@buoh/signal-engine/servicio: PostgreSQL y R2, sin WebSocket ni procesos (ADR-0026 §1)', () => {
  let urls: readonly string[];

  beforeAll(() => {
    expect(existsSync(SERVICE_ENTRY), 'ejecuta antes pnpm run build').toBe(true);
    urls = loadedBy('@buoh/signal-engine/servicio');
  }, 120_000);

  it('carga los clientes de PostgreSQL y de R2, ninguno de WebSocket, y no node:child_process', () => {
    expect(urls).toContain(pathToFileURL(SERVICE_ENTRY).href);
    const clients = new Set(
      urls.map((url) => CLIENTS.exec(url)?.[1]).filter((item) => item !== undefined),
    );
    expect([...clients].sort()).toEqual(['@aws-sdk', 'pg']);
    expect(urls).not.toContain('node:child_process');
  });
});

describe('la entrada de buoh-senales (PR 3b2 de ADR-0026 §13)', () => {
  it('sin configuración sale con 2, nombra las variables y no carga WebSocket ni node:child_process', () => {
    expect(existsSync(CLI_ENTRY), 'ejecuta antes pnpm run build').toBe(true);
    const result = run(pathToFileURL(CLI_ENTRY).href);
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stderr.trim())).toEqual({
      event: 'shadow_config_invalid',
      variables: [
        'BUOH_DEPLOYMENT_ENVIRONMENT',
        'BUOH_POSTGRES_PASSWORD',
        'BUOH_S3_ACCESS_KEY_ID',
        'BUOH_S3_SECRET_ACCESS_KEY',
      ],
    });
    const clients = new Set(
      result.urls.map((url) => CLIENTS.exec(url)?.[1]).filter((item) => item !== undefined),
    );
    expect([...clients].sort()).toEqual(['@aws-sdk', 'pg']);
    expect(result.urls).not.toContain('node:child_process');
  });
});
