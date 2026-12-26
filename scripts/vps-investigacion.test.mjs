import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// El VPS del motor de investigación (ADR-0023 §8 y §13; ADR-0024 §9; PR 5d1 y 5d2 de ADR-0023
// §14): que cada unidad de systemd lleva sus directivas de aislamiento, su usuario y sus límites,
// que solo buoh-motor tiene sus tres credenciales y buoh-motor-diagnostico sus dos tokens de R2, y
// que las unidades, el script y las reglas nombran lo mismo que
// el código del motor y de apps/backtest. `systemd-analyze verify`, `shellcheck` y la prueba sin
// red corren en CI, en el trabajo infra:vps.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const vps = join(root, 'infra/vps-investigacion');
const read = (path) => readFileSync(join(root, path), 'utf8');

/** Las directivas de una unidad, por sección: cada clave con sus valores, en orden. */
function parseUnit(name) {
  const sections = new Map();
  let section = null;
  read(`infra/vps-investigacion/systemd/${name}`)
    .split('\n')
    .forEach((raw, index) => {
      const line = raw.trim();
      if (line === '' || line.startsWith('#')) {
        return;
      }
      const header = /^\[([A-Za-z]+)\]$/.exec(line);
      if (header !== null) {
        section = new Map();
        sections.set(header[1], section);
        return;
      }
      const directive = /^([A-Za-z]+)=(.*)$/.exec(line);
      assert.ok(section !== null && directive !== null, `${name}:${String(index + 1)}: ${line}`);
      const values = section.get(directive[1]) ?? [];
      values.push(directive[2]);
      section.set(directive[1], values);
    });
  return sections;
}

const one = (section, key) => {
  const values = section.get(key) ?? [];
  assert.equal(values.length, 1, `${key} una vez`);
  return values[0];
};

const UNITS = readdirSync(join(vps, 'systemd')).sort();
const SERVICES = UNITS.filter((name) => name.endsWith('.service'));

// El aislamiento de buoh-motor (ADR-0023 §8), que llevan todas las unidades de servicio.
const ISOLATION = {
  NoNewPrivileges: 'yes',
  ProtectSystem: 'strict',
  ProtectHome: 'yes',
  PrivateTmp: 'yes',
  PrivateDevices: 'yes',
  ProtectKernelTunables: 'yes',
  ProtectKernelModules: 'yes',
  ProtectKernelLogs: 'yes',
  ProtectControlGroups: 'yes',
  ProtectClock: 'yes',
  ProtectHostname: 'yes',
  ProtectProc: 'invisible',
  RestrictNamespaces: 'yes',
  RestrictRealtime: 'yes',
  RestrictSUIDSGID: 'yes',
  LockPersonality: 'yes',
  RemoveIPC: 'yes',
  SystemCallArchitectures: 'native',
  SystemCallFilter: '@system-service',
  SystemCallErrorNumber: 'EPERM',
  CapabilityBoundingSet: '',
  AmbientCapabilities: '',
};

// Usuario, memoria, prioridad, máscara y familias de sockets de cada servicio.
const EXPECTED = {
  'buoh-motor.service': {
    User: 'buoh-motor',
    MemoryMax: '6G',
    UMask: '0027',
    RestrictAddressFamilies: 'AF_INET AF_INET6 AF_UNIX',
  },
  'buoh-motor-diagnostico.service': {
    User: 'buoh-motor',
    MemoryMax: '512M',
    UMask: '0077',
    RestrictAddressFamilies: 'AF_INET AF_INET6 AF_UNIX',
  },
  'buoh-motor-actualizar.service': {
    User: 'buoh-actualizador',
    MemoryMax: '1G',
    UMask: '0022',
    RestrictAddressFamilies: 'AF_INET AF_INET6 AF_UNIX',
  },
  'buoh-motor-probar.service': {
    User: 'buoh-actualizador',
    MemoryMax: '1G',
    UMask: '0022',
    PrivateNetwork: 'yes',
    // Las guardas de pytest esperan su propio error al abrir un socket (tests/test_guards.py).
    RestrictAddressFamilies: 'AF_INET AF_INET6 AF_UNIX',
  },
  'buoh-motor-compilar@.service': {
    User: 'buoh-compilador',
    MemoryMax: '1G',
    UMask: '0002',
    PrivateNetwork: 'yes',
    RestrictAddressFamilies: 'AF_UNIX',
  },
  'buoh-backtest.service': {
    User: 'buoh-backtest',
    MemoryMax: '512M',
    UMask: '0027',
    PrivateNetwork: 'yes',
    RestrictAddressFamilies: 'none',
    RuntimeMaxSec: '12h',
  },
};

test('cada servicio lleva el aislamiento de buoh-motor, su usuario y sus límites', () => {
  assert.deepEqual(SERVICES, Object.keys(EXPECTED).sort());
  for (const name of SERVICES) {
    const service = parseUnit(name).get('Service');
    assert.ok(service !== undefined, name);
    for (const [key, value] of Object.entries({ ...ISOLATION, ...EXPECTED[name], Nice: '10' })) {
      assert.equal(one(service, key), value, `${name}: ${key}`);
    }
    assert.equal(one(service, 'Group'), EXPECTED[name].User, `${name}: su propio grupo`);
    // Numba compila en memoria (ADR-0023 §8), y Node también.
    assert.equal(service.has('MemoryDenyWriteExecute'), false, name);
    assert.equal(service.has('DynamicUser'), false, name);
  }
});

test('solo buoh-motor tiene credenciales, las tres de su configuración, y el diagnóstico sus dos tokens de R2', () => {
  const config = read('research/python/buoh_research/config.py');
  const names = ['API_CREDENTIAL', 'CAPTURE_CREDENTIAL', 'RESEARCH_CREDENTIAL'].map(
    (constant) => new RegExp(`^${constant}: Final = "([a-z0-9-]+)"$`, 'mu').exec(config)?.[1],
  );
  const path = (name) => `${name}:/etc/buoh-motor/credenciales/${name}.cred`;
  const motor = parseUnit('buoh-motor.service').get('Service');
  assert.deepEqual(motor.get('LoadCredentialEncrypted'), names.map(path));
  // El diagnóstico, sin la credencial del motor: no llama a la API (load_diagnostic_keys).
  const diagnostic = parseUnit('buoh-motor-diagnostico.service').get('Service');
  assert.deepEqual(diagnostic.get('LoadCredentialEncrypted'), names.slice(1).map(path));
  for (const name of SERVICES.filter(
    (item) => item !== 'buoh-motor.service' && item !== 'buoh-motor-diagnostico.service',
  )) {
    const service = parseUnit(name).get('Service');
    for (const key of service.keys()) {
      assert.ok(!/Credential/u.test(key), `${name}: ${key}`);
    }
  }
  for (const key of diagnostic.keys()) {
    assert.ok(!/Credential/u.test(key) || key === 'LoadCredentialEncrypted', key);
  }
});

test('el diagnóstico corre desde la versión actual, solo cuando lo arranca el propietario, y lleva las unidades del contrato', () => {
  const unit = parseUnit('buoh-motor-diagnostico.service');
  const service = unit.get('Service');
  assert.equal(one(service, 'Type'), 'oneshot');
  assert.equal(
    one(service, 'ExecStart'),
    '/var/lib/buoh-actualizador/actual/research/python/.venv/bin/python -m buoh_research.diagnostic --config /etc/buoh-motor/motor.json',
  );
  assert.equal(
    one(service, 'WorkingDirectory'),
    '/var/lib/buoh-actualizador/actual/research/python',
  );
  // Solo lee: ninguna carpeta con escritura, y nada lo arranca solo.
  assert.equal(service.has('ReadWritePaths'), false);
  assert.equal(unit.has('Install'), false);
  // Las unidades que lleva son las de este directorio, salvo él mismo y la plantilla.
  const contract = read('packages/contracts/src/research.ts');
  const block =
    /^export const RESEARCH_VPS_UNITS = \[\n([^\]]+)\] as const;$/mu.exec(contract)?.[1] ?? '';
  const listed = [...block.matchAll(/'([a-z.@-]+)'/gu)].map((match) => match[1]);
  assert.deepEqual(
    listed,
    UNITS.filter((name) => name !== 'buoh-motor-diagnostico.service' && !name.includes('@')),
  );
  const python = read('research/python/buoh_research/diagnostic.py');
  const units = /^UNITS: Final = \(\n([^)]+)\)$/mu.exec(python)?.[1] ?? '';
  assert.deepEqual(
    [...units.matchAll(/"([a-z.@-]+)"/gu)].map((match) => match[1]),
    listed,
  );
});

test('buoh-motor arranca la orden del servicio y se reinicia con una espera que crece', () => {
  const service = parseUnit('buoh-motor.service').get('Service');
  assert.equal(
    one(service, 'ExecStart'),
    '/var/lib/buoh-actualizador/actual/research/python/.venv/bin/python -m buoh_research.start --config /etc/buoh-motor/motor.json',
  );
  // También tras una salida sin fallo: el ciclo sale para cambiar de versión (PR 5c).
  assert.equal(one(service, 'Restart'), 'always');
  assert.equal(one(service, 'RestartSec'), '30s');
  assert.equal(one(service, 'RestartMaxDelaySec'), '1h');
  assert.equal(one(service, 'ReadWritePaths'), '/var/lib/buoh-motor');
});

test('el actualizador revisa con red cada 15 minutos y prueba sin red, sin quitar las en uso', () => {
  const unit = parseUnit('buoh-motor-actualizar.service');
  assert.equal(one(unit.get('Unit'), 'OnSuccess'), 'buoh-motor-probar.service');
  assert.equal(
    one(unit.get('Service'), 'ExecStart'),
    '/usr/local/lib/buoh-motor/actualizador.sh revisar --raiz /var/lib/buoh-actualizador',
  );
  assert.equal(
    one(parseUnit('buoh-motor-actualizar.timer').get('Timer'), 'OnUnitInactiveSec'),
    '15min',
  );
  // Si uv, pnpm o pytest pasan de MemoryMax, solo muere ese proceso y el actualizador guarda su
  // fallo; con la política de systemd, pararía la unidad sin guardarlo.
  for (const name of ['buoh-motor-actualizar.service', 'buoh-motor-probar.service']) {
    assert.equal(one(parseUnit(name).get('Service'), 'OOMPolicy'), 'continue', name);
  }
  const start = read('research/python/buoh_research/start.py');
  const inUse = /^IN_USE_FILE: Final = "([a-z.-]+)"$/mu.exec(start)?.[1];
  assert.equal(
    one(parseUnit('buoh-motor-probar.service').get('Service'), 'ExecStart'),
    `/usr/local/lib/buoh-motor/actualizador.sh probar --raiz /var/lib/buoh-actualizador --en-uso /var/lib/buoh-motor/estado/${inUse}`,
  );
});

test('apps/backtest se compila con un usuario que solo escribe su versión, y solo esa unidad', () => {
  const updater = read('research/python/buoh_research/updater.py');
  const unitName = /^COMPILE_UNIT: Final = "([a-z-]+)@\{commit\}\.service"$/mu.exec(updater)?.[1];
  assert.equal(`${unitName}@.service`, 'buoh-motor-compilar@.service');
  const filter = /^BACKTEST_FILTER: Final = "([^"]+)"$/mu.exec(updater)?.[1];
  const service = parseUnit('buoh-motor-compilar@.service').get('Service');
  assert.equal(one(service, 'ReadWritePaths'), '/var/lib/buoh-actualizador/versiones/%i');
  assert.equal(one(service, 'WorkingDirectory'), '/var/lib/buoh-actualizador/versiones/%i');
  assert.deepEqual(service.get('ExecStart'), [
    // De uno en uno: dos tsc a la vez pasaban de MemoryMax (ADR-0024 §9).
    `/usr/local/bin/pnpm --config.verify-deps-before-run=false --workspace-concurrency=1 --stream --filter=${filter} run build`,
    '/usr/local/bin/pnpm --config.verify-deps-before-run=false --filter=@buoh/backtest run test --no-fs-module-cache',
  ]);
  // La regla de polkit solo deja al actualizador arrancar esa plantilla, con un commit.
  const rule = read('infra/vps-investigacion/polkit/50-buoh-motor.rules');
  assert.match(rule, /subject\.user === 'buoh-actualizador'/u);
  assert.match(rule, /action\.lookup\('verb'\) === 'start'/u);
  assert.ok(rule.includes(String.raw`/^buoh-motor-compilar@[0-9a-f]{40}\.service$/`));
});

test('buoh-backtest corre los encargos de la carpeta del motor, que mira su unidad .path', () => {
  const jobs = read('research/python/buoh_research/view_jobs.py');
  const folder = (constant) =>
    new RegExp(`^${constant}: Final = "([a-z-]+)"$`, 'mu').exec(jobs)?.[1];
  const base = '/var/lib/buoh-motor/encargos';
  assert.deepEqual(parseUnit('buoh-backtest.path').get('Path').get('DirectoryNotEmpty'), [
    `${base}/${folder('JOBS')}`,
    `${base}/${folder('RUNNING')}`,
  ]);
  const service = parseUnit('buoh-backtest.service').get('Service');
  assert.equal(one(service, 'ExecStart'), '/usr/local/lib/buoh-motor/backtest.sh correr');
  assert.equal(one(service, 'ExecStopPost'), '/usr/local/lib/buoh-motor/backtest.sh terminar');
  assert.equal(one(service, 'ReadWritePaths'), base);
  assert.equal(one(service, 'ReadOnlyPaths'), '/var/lib/buoh-motor/cache');
  const script = read('infra/vps-investigacion/backtest.sh');
  assert.match(script, /^carpeta=\/var\/lib\/buoh-motor\/encargos$/mu);
  assert.match(script, /^cache=\/var\/lib\/buoh-motor\/cache$/mu);
});

test('el script instala uv y pnpm en sus versiones fijadas y escribe la configuración del motor', () => {
  const script = read('infra/vps-investigacion/preparar.sh');
  const constant = (name) => new RegExp(`^readonly ${name}=(.+)$`, 'mu').exec(script)?.[1];
  const pyproject = read('research/python/pyproject.toml');
  assert.equal(`==${constant('UV_VERSION')}`, /^required-version = "(.+)"$/mu.exec(pyproject)?.[1]);
  // El mismo hash de uv que fija CI para research:python.
  assert.ok(read('.github/workflows/verify.yml').includes(`checksum: ${constant('UV_SHA256')}`));
  const manifest = JSON.parse(read('package.json'));
  assert.equal(`pnpm@${constant('PNPM_VERSION')}`, manifest.packageManager);
  assert.match(constant('PNPM_SHA256'), /^[0-9a-f]{64}$/u);
  // El origen de la API lo pide el script (ADR-0028 §12, paso 4): el que tenía buoh-api en Render o
  // el del VPS de producción, con la forma de check_origin, y ninguno fijo.
  assert.equal(constant('API_ORIGIN'), undefined);
  assert.doesNotMatch(script, /onrender\.com"?$/mu);
  const forma = new RegExp(/^readonly ORIGEN='(.+)'$/mu.exec(script)?.[1] ?? '^$', 'u');
  for (const valid of [
    'https://buoh-api.onrender.com',
    'https://203.0.113.7',
    'https://203.0.113.7:8443',
  ]) {
    assert.match(valid, forma);
  }
  for (const invalid of ['http://203.0.113.7', 'https://203.0.113.7/api', 'https://a@b', '']) {
    assert.doesNotMatch(invalid, forma);
  }
  assert.match(script, /\[\[ \$origen =~ \$ORIGEN \]\]/u);
  // --origen solo cambia api_origin y reinicia el motor, que lo lee al arrancar.
  assert.match(script, /documento\["api_origin"\] = os\.environ\["ORIGEN_NUEVO"\]/u);
  assert.match(script, /if \[ "\$pedir_origen" = si \]; then\n {2}cambiar_origen\n {2}exit 0\n/u);
  // Las claves de la configuración, las de config.py y ninguna más.
  const config = read('research/python/buoh_research/config.py');
  const block = /^CONFIG_KEYS: Final = frozenset\(\n {4}\{\n([^}]+)\}/mu.exec(config)?.[1] ?? '';
  const keys = [...block.matchAll(/"([a-z_]+)"/gu)].map((match) => match[1]).sort();
  const format = /printf '(\{"account_id".+\})\\n'/u.exec(script)?.[1] ?? '';
  const written = [...format.matchAll(/"([a-z_]+)":/gu)].map((match) => match[1]);
  assert.deepEqual(written, keys);
  assert.ok(keys.length > 0);
  // Los secretos se leen sin eco, y nada los muestra.
  assert.match(script, /read -r -s -p/u);
  assert.doesNotMatch(script, /set -x|bash -x|printenv|\bset\s*$/mu);
});

test(
  'backtest.sh corre la versión del primer encargo solo si es una de las listas',
  { skip: process.platform === 'win32' ? 'necesita sh' : false },
  () => {
    const temporary = mkdtempSync(join(tmpdir(), 'buoh-backtest-'));
    try {
      const raiz = join(temporary, 'actualizador');
      const carpeta = join(temporary, 'encargos');
      const cache = join(temporary, 'cache');
      const current = 'a'.repeat(40);
      const other = 'b'.repeat(40);
      const missing = 'c'.repeat(40);
      for (const commit of [current, other]) {
        const bin = join(raiz, 'versiones', commit, 'node_modules', '.bin');
        mkdirSync(bin, { recursive: true });
        // Un Node falso: escribe qué versión corrió y con qué argumentos.
        writeFileSync(join(bin, 'node'), `#!/bin/sh\necho ${commit} "$@"\n`, { mode: 0o755 });
      }
      symlinkSync(join('versiones', current), join(raiz, 'actual'));
      writeFileSync(
        join(raiz, 'instaladas.json'),
        JSON.stringify({
          current,
          format: 'buoh-research-versions',
          format_version: 1,
          installed: [other, current],
        }),
      );
      mkdirSync(join(carpeta, 'encargos'), { recursive: true });
      const script = join(temporary, 'backtest.sh');
      writeFileSync(
        script,
        read('infra/vps-investigacion/backtest.sh')
          .replace(/^raiz=.*$/mu, `raiz=${raiz}`)
          .replace(/^carpeta=.*$/mu, `carpeta=${carpeta}`)
          .replace(/^cache=.*$/mu, `cache=${cache}`),
      );
      const run = (order) => execFileSync('sh', [script, order], { encoding: 'utf8' }).trim();
      const cli = (commit) => join(raiz, 'versiones', commit, 'apps/backtest/dist/encargo-cli.js');
      const correr = (commit) =>
        `${commit} ${cli(commit)} correr --carpeta ${carpeta} --cache ${cache} --version ${commit}`;
      const job = (name, text) => {
        rmSync(join(carpeta, 'encargos'), { recursive: true });
        mkdirSync(join(carpeta, 'encargos'));
        if (name !== null) {
          writeFileSync(join(carpeta, 'encargos', name), text);
        }
      };
      const name = `${'0'.repeat(64)}.json`;
      const tail = (commit) => `{"datasets":[],"schema_version":"1.0.0","version":"${commit}"}`;

      job(null, '');
      assert.equal(run('correr'), correr(current));
      job(name, tail(other));
      assert.equal(run('correr'), correr(other));
      // Una versión que no está lista, otro nombre, o `version` que no es la última clave: la
      // actual, y encargo-cli.js le da al encargo su código.
      job(name, tail(missing));
      assert.equal(run('correr'), correr(current));
      job(`x${name.slice(1)}`, tail(other));
      assert.equal(run('correr'), correr(current));
      job(name, `{"version":"${other}","x":"${'0'.repeat(40)}"}`);
      assert.equal(run('correr'), correr(current));
      job(name, tail(other.toUpperCase()));
      assert.equal(run('correr'), correr(current));
      job(name, `${other}"}`);
      assert.equal(run('correr'), correr(current));
      // Con dos, la del primero en orden, que es el que toma encargo-cli.js.
      job(name, tail(other));
      writeFileSync(join(carpeta, 'encargos', `${'f'.repeat(64)}.json`), tail(current));
      assert.equal(run('correr'), correr(other));
      job(name, tail(other));
      assert.equal(run('terminar'), `${current} ${cli(current)} terminar --carpeta ${carpeta}`);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  },
);

test('los scripts son ejecutables', () => {
  for (const name of ['preparar.sh', 'actualizador.sh', 'backtest.sh', 'comprobar-unidades.sh']) {
    assert.ok((statSync(join(vps, name)).mode & 0o111) !== 0, name);
  }
});
