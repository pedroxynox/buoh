import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { beforeAll, describe, expect, it } from 'vitest';

// `apps/backtest` no trae ningún cliente de red (ADR-0024 §9): en el VPS corre sin red ni
// credenciales, y en la API lee con el almacenamiento que le pasa la API. Se prueba sobre el
// JavaScript compilado, como la ruta `lectura` del worker: un proceso de Node aparte, con un
// entorno vacío, importa el paquete por su nombre, y su ruta `ejecutar`, la que carga el proceso
// hijo de la API, con un gancho de resolución (`module.registerHooks`) que anota la URL de cada
// módulo que se resuelve. Que el gancho ve los módulos de Node lo demuestra `node:zlib`, que el
// paquete sí carga, o `node:crypto` en la ruta `estadistica`, que no lee datos.

const PACKAGE_ROOT = resolve(import.meta.dirname, '..');
const ENTRIES = [
  { name: '@buoh/backtest', path: resolve(PACKAGE_ROOT, 'dist/index.js'), witness: 'node:zlib' },
  {
    name: '@buoh/backtest/ejecutar',
    path: resolve(PACKAGE_ROOT, 'dist/ejecutar.js'),
    witness: 'node:zlib',
  },
  // Lo que corre `buoh-backtest` en el VPS: `dist/encargo-cli.js` solo importa esta ruta
  // (precisión del PR 5a de ADR-0023 §14).
  {
    name: '@buoh/backtest/encargo',
    path: resolve(PACKAGE_ROOT, 'dist/encargo.js'),
    witness: 'node:zlib',
  },
  // Lo que carga cada hilo de un encargo repartido (precisión de ADR-0024 §9), que `encargo.js`
  // lanza por su archivo y no importa. No es una ruta del paquete: se importa por su URL, y fuera de
  // un hilo no hace nada.
  {
    name: 'dist/repeticion-hilo.js',
    path: resolve(PACKAGE_ROOT, 'dist/repeticion-hilo.js'),
    witness: 'node:worker_threads',
  },
  // La estadística de la evidencia, que usan la API y `buoh-backtest` (ADR-0025 §8).
  {
    name: '@buoh/backtest/estadistica',
    path: resolve(PACKAGE_ROOT, 'dist/estadistica/index.js'),
    witness: 'node:crypto',
  },
];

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

/** Los módulos de red, de procesos o de los clientes del sistema de datos, por su URL. */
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

describe.each(ENTRIES)('$name sin red (ADR-0024 §9)', ({ name, path, witness }) => {
  let urls: readonly string[];

  beforeAll(() => {
    expect(existsSync(path), 'ejecuta antes pnpm run build').toBe(true);
    const specifier = name.startsWith('@buoh/') ? name : pathToFileURL(path).href;
    const run = spawnSync(process.execPath, ['--input-type=module', '--eval', PROBE, specifier], {
      cwd: PACKAGE_ROOT,
      encoding: 'utf8',
      env: {},
      timeout: 60_000,
    });
    expect(run.status, run.stderr).toBe(0);
    urls = JSON.parse(run.stdout) as string[];
  }, 120_000);

  it('importarlo no carga ningún módulo de red ni ningún cliente', () => {
    expect(urls).toContain(pathToFileURL(path).href);
    expect(urls).toContain(witness);
    const loaded = urls
      .map((url) => (url.startsWith('node:') ? url : CLIENTS.exec(url)?.[1]))
      .filter(
        (item) => item !== undefined && (NETWORK.includes(item) || !item.startsWith('node:')),
      );
    expect(loaded).toEqual([]);
  });
});

describe('@buoh/backtest y sus dependencias', () => {
  it('solo depende de los paquetes de buoh', () => {
    const manifest = JSON.parse(readFileSync(resolve(PACKAGE_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    expect(
      Object.keys(manifest.dependencies ?? {}).every((name) => name.startsWith('@buoh/')),
    ).toBe(true);
  });
});
