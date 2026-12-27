/**
 * La orden de `buoh-backtest` en el VPS (ADR-0024 §9; precisión del PR 5a de ADR-0023 §14 y del
 * PR 5b de ADR-0024 §12), que corre los encargos de la vista y de la repetición:
 *
 *   node dist/encargo-cli.js correr --carpeta <carpeta de los encargos> --cache <caché del motor> --version <commit>
 *   node dist/encargo-cli.js terminar --carpeta <carpeta de los encargos>
 *
 * `correr` corre los encargos que haya; `terminar`, en `ExecStopPost=`, deja un resultado fallido a
 * los que se quedaron sin el suyo, con el código de `SERVICE_RESULT`. Sale con 0, con 2 si la orden
 * no es válida, y con 1 si no pudo escribir un resultado. No escribe nada más que una línea con
 * cuántos encargos trató y, en stderr, el aviso de Node de cada encargo de la repetición que, tras
 * fallar uno de sus hilos, fue en un solo recorrido (`BUOH_ENCARGO_EN_UN_RECORRIDO`).
 */
import { finishJobs, runJobs } from './encargo.js';

const USAGE =
  'uso: encargo-cli.js correr --carpeta <carpeta> --cache <caché> --version <commit>\n' +
  '     encargo-cli.js terminar --carpeta <carpeta>\n';

function options(args: readonly string[], names: readonly string[]): Map<string, string> | null {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index]?.replace(/^--/u, '');
    const value = args[index + 1];
    if (
      name === undefined ||
      value === undefined ||
      !args[index]?.startsWith('--') ||
      !names.includes(name) ||
      values.has(name) ||
      value === ''
    ) {
      return null;
    }
    values.set(name, value);
  }
  return values.size === names.length ? values : null;
}

async function main(args: readonly string[]): Promise<number> {
  const [command, ...rest] = args;
  if (command === 'correr') {
    const values = options(rest, ['carpeta', 'cache', 'version']);
    const version = values?.get('version');
    if (values === null || version === undefined || !/^[0-9a-f]{40}$/u.test(version)) {
      process.stderr.write(USAGE);
      return 2;
    }
    const count = await runJobs({
      cache: values.get('cache') ?? '',
      folder: values.get('carpeta') ?? '',
      version,
    });
    process.stdout.write(`${JSON.stringify({ encargos: count })}\n`);
    return 0;
  }
  if (command === 'terminar') {
    const values = options(rest, ['carpeta']);
    if (values === null) {
      process.stderr.write(USAGE);
      return 2;
    }
    const count = await finishJobs(values.get('carpeta') ?? '', process.env['SERVICE_RESULT']);
    process.stdout.write(`${JSON.stringify({ sin_resultado: count })}\n`);
    return 0;
  }
  process.stderr.write(USAGE);
  return 2;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  // Solo su clase: el mensaje puede llevar rutas del VPS.
  const name = error instanceof Error ? error.name : 'Error';
  const code =
    error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : '';
  process.stderr.write(`${name}${code === '' ? '' : ` ${code}`}\n`);
  process.exitCode = 1;
}
