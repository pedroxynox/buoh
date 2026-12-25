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
// que tampoco carga ningún cliente de WebSocket ni de bróker, ni `node:child_process`.

const PACKAGE_ROOT = resolve(import.meta.dirname, '..');
const ENTRY = resolve(PACKAGE_ROOT, 'dist/index.js');
const SERVICE_ENTRY = resolve(PACKAGE_ROOT, 'dist/servicio.js');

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

/** Las URL de los módulos que carga importar `specifier` en un proceso aparte. */
function loadedBy(specifier: string): readonly string[] {
  const run = spawnSync(process.execPath, ['--input-type=module', '--eval', PROBE, specifier], {
    cwd: PACKAGE_ROOT,
    encoding: 'utf8',
    env: {},
    timeout: 60_000,
  });
  expect(run.status, run.stderr).toBe(0);
  return JSON.parse(run.stdout) as string[];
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

  it('solo depende de los paquetes de buoh y del cliente de PostgreSQL', () => {
    const manifest = JSON.parse(readFileSync(resolve(PACKAGE_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    expect(
      Object.keys(manifest.dependencies ?? {}).filter((name) => !name.startsWith('@buoh/')),
    ).toEqual(['pg']);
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
