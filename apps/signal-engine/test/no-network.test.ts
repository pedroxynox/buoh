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
// PostgreSQL ni R2: los trae el servicio, en el PR 3b, con su propia prueba.

const PACKAGE_ROOT = resolve(import.meta.dirname, '..');
const ENTRY = resolve(PACKAGE_ROOT, 'dist/index.js');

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

describe('@buoh/signal-engine sin red (ADR-0026 §1)', () => {
  let urls: readonly string[];

  beforeAll(() => {
    expect(existsSync(ENTRY), 'ejecuta antes pnpm run build').toBe(true);
    const run = spawnSync(
      process.execPath,
      ['--input-type=module', '--eval', PROBE, '@buoh/signal-engine'],
      { cwd: PACKAGE_ROOT, encoding: 'utf8', env: {}, timeout: 60_000 },
    );
    expect(run.status, run.stderr).toBe(0);
    urls = JSON.parse(run.stdout) as string[];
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

  it('solo depende de los paquetes de buoh', () => {
    const manifest = JSON.parse(readFileSync(resolve(PACKAGE_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    expect(
      Object.keys(manifest.dependencies ?? {}).every((name) => name.startsWith('@buoh/')),
    ).toBe(true);
  });
});
