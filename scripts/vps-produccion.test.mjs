import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  argumentosDeLosAvisos,
  catalogoRechazado,
  decidirSalud,
  diario,
  lineasDelDiario,
  simbolosDe,
  VENTANA_CATALOGO_MS,
  VENTANA_INGESTA_MS,
} from '../infra/vps-produccion/vigilar-operaciones.mjs';

// El VPS de producción (ADR-0028 §4 a §11; PR 1 de su §15): que cada unidad lleva el aislamiento
// del VPS del motor, su usuario y sus límites; que la captura, las operaciones y la API reciben las
// mismas variables que tenían sus servicios en Render, con sus órdenes; que Caddy, PostgreSQL,
// pgBackRest, SSH y el cortafuegos dicen lo que fija la ADR, y la decisión de la vigilancia «salud».
// `systemd-analyze verify`, `shellcheck` y la prueba del proxy de Caddy corren en CI, en infra:vps.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const vps = join(root, 'infra/vps-produccion');
const read = (path) => readFileSync(join(root, path), 'utf8');

/** Las directivas de una unidad, por sección: cada clave con sus valores, en orden. */
function parseUnit(name) {
  const sections = new Map();
  let section = null;
  read(`infra/vps-produccion/systemd/${name}`)
    .split('\n')
    .forEach((raw, index) => {
      const line = raw.trim();
      if (line === '' || line.startsWith('#')) {
        return;
      }
      const header = /^\[([A-Za-z]+)\]$/u.exec(line);
      if (header !== null) {
        section = new Map();
        sections.set(header[1], section);
        return;
      }
      const directive = /^([A-Za-z]+)=(.*)$/u.exec(line);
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

// El aislamiento del VPS del motor (ADR-0023 §8), que llevan las unidades de buoh (ADR-0028 §4).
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
  RestrictAddressFamilies: 'AF_INET AF_INET6 AF_UNIX',
  SystemCallArchitectures: 'native',
  SystemCallFilter: '@system-service',
  SystemCallErrorNumber: 'EPERM',
  CapabilityBoundingSet: '',
  AmbientCapabilities: '',
  UMask: '0077',
};

const NODE = '/var/lib/buoh-produccion/actual/node_modules/.bin/node';
const ARRANCAR = '/usr/local/lib/buoh-produccion/arrancar.sh';
const CREDENCIALES = '/etc/buoh-produccion/credenciales/';

// Cada servicio de Render que se muda, con su unidad, su usuario y lo que solo tiene el VPS.
const MUDADOS = {
  'buoh-ingesta': { unit: 'buoh-ingesta@.service', user: 'buoh-ingesta', extra: [] },
  // La contraseña de buoh_senales, que no existía en Render (PR 4 de ADR-0026 §13).
  'buoh-operaciones': {
    unit: 'buoh-operaciones.service',
    user: 'buoh-operaciones',
    extra: ['BUOH_SENALES_POSTGRES_PASSWORD'],
  },
  // La variable que pone la API en 127.0.0.1 (ADR-0028 §6).
  'buoh-api': { unit: 'buoh-api.service', user: 'buoh-api', extra: ['BUOH_API_HOST'] },
};

// Las unidades que corren como otro usuario o sin el aislamiento entero, y por qué.
const OTHERS = {
  // pgBackRest lee los datos de PostgreSQL como postgres; RemoveIPC=yes borraría la memoria
  // compartida del servidor al terminar la copia.
  'buoh-copias@.service': 'postgres',
  // Reinicia el VPS: corre como root.
  'buoh-reiniciar.service': null,
};

/**
 * Lo que tenían sus servicios en `render-datos.yaml` hasta que lo quitó el PR 6 de ADR-0028 §15, el
 * día 8 de la mudanza: su orden y sus variables, con el valor de las que lo fijan (`null`, las que
 * daba Render o un secreto). Las unidades del VPS siguen dándoles lo mismo.
 */
const RENDER = {
  'buoh-ingesta': {
    start:
      'node --max-semi-space-size=1 --max-old-space-size=256 apps/market-data-worker/dist/cli/ingest.js --live --symbol R_100 --symbol frxXAUUSD',
    env: new Map([
      ['BUOH_DEPLOYMENT_ENVIRONMENT', 'production'],
      ['BUOH_POSTGRES_HOST', null],
      ['BUOH_POSTGRES_PORT', null],
      ['BUOH_POSTGRES_DB', null],
      ['BUOH_POSTGRES_USER', 'buoh_ingesta'],
      ['BUOH_POSTGRES_PASSWORD', null],
      ['BUOH_POSTGRES_SSLMODE', 'require'],
      ['BUOH_S3_ENDPOINT', null],
      ['BUOH_S3_REGION', 'auto'],
      ['BUOH_S3_BUCKET', 'buoh-captura'],
      ['BUOH_S3_ACCESS_KEY_ID', null],
      ['BUOH_S3_SECRET_ACCESS_KEY', null],
    ]),
  },
  'buoh-operaciones': {
    start:
      'node --max-semi-space-size=1 --max-old-space-size=256 apps/market-data-worker/dist/cli/operations.js',
    env: new Map([
      ['BUOH_DEPLOYMENT_ENVIRONMENT', 'production'],
      ['BUOH_DUENO_POSTGRES_HOST', null],
      ['BUOH_DUENO_POSTGRES_PORT', null],
      ['BUOH_DUENO_POSTGRES_DB', null],
      ['BUOH_DUENO_POSTGRES_USER', null],
      ['BUOH_DUENO_POSTGRES_PASSWORD', null],
      ['BUOH_DUENO_POSTGRES_SSLMODE', 'require'],
      ['BUOH_INGESTA_POSTGRES_PASSWORD', null],
      ['BUOH_API_POSTGRES_PASSWORD', null],
      ['BUOH_API_LECTURA_POSTGRES_PASSWORD', null],
      ['BUOH_SALUD_POSTGRES_PASSWORD', null],
      ['BUOH_AGENTE_POSTGRES_PASSWORD', null],
      ['BUOH_PUBLICACION_POSTGRES_PASSWORD', null],
      ['BUOH_LOTES_POSTGRES_PASSWORD', null],
      ['BUOH_SALUD_S3_ENDPOINT', null],
      ['BUOH_SALUD_S3_REGION', 'auto'],
      ['BUOH_SALUD_S3_BUCKET', 'buoh-captura'],
      ['BUOH_SALUD_S3_ACCESS_KEY_ID', null],
      ['BUOH_SALUD_S3_SECRET_ACCESS_KEY', null],
      ['BUOH_OPERACIONES_S3_ENDPOINT', null],
      ['BUOH_OPERACIONES_S3_REGION', 'auto'],
      ['BUOH_OPERACIONES_S3_BUCKET', 'buoh-captura'],
      ['BUOH_OPERACIONES_S3_ACCESS_KEY_ID', null],
      ['BUOH_OPERACIONES_S3_SECRET_ACCESS_KEY', null],
      ['BUOH_LOTES_S3_ENDPOINT', null],
      ['BUOH_LOTES_S3_REGION', 'auto'],
      ['BUOH_LOTES_S3_BUCKET', 'buoh-captura'],
      ['BUOH_LOTES_S3_ACCESS_KEY_ID', null],
      ['BUOH_LOTES_S3_SECRET_ACCESS_KEY', null],
      ['BUOH_OPERACIONES_SIMBOLOS', 'R_100,frxXAUUSD'],
    ]),
  },
  'buoh-api': {
    start: 'node --max-semi-space-size=1 --max-old-space-size=256 apps/api/dist/cli/serve.js',
    env: new Map([
      ['BUOH_DEPLOYMENT_ENVIRONMENT', 'production'],
      ['BUOH_API_ORIGIN', 'https://buoh-api.onrender.com'],
      ['BUOH_POSTGRES_HOST', null],
      ['BUOH_POSTGRES_PORT', null],
      ['BUOH_POSTGRES_DB', null],
      ['BUOH_POSTGRES_USER', 'buoh_api'],
      ['BUOH_POSTGRES_PASSWORD', null],
      ['BUOH_POSTGRES_SSLMODE', 'require'],
      ['BUOH_API_LECTURA_POSTGRES_PASSWORD', null],
      ['BUOH_API_S3_ENDPOINT', null],
      ['BUOH_API_S3_REGION', 'auto'],
      ['BUOH_API_S3_BUCKET', 'buoh-captura'],
      ['BUOH_API_S3_ACCESS_KEY_ID', null],
      ['BUOH_API_S3_SECRET_ACCESS_KEY', null],
      ['BUOH_API_INVESTIGACION_S3_ACCESS_KEY_ID', null],
      ['BUOH_API_INVESTIGACION_S3_SECRET_ACCESS_KEY', null],
      ['BUOH_API_MOTOR_IPS', null],
      ['BUOH_API_PASSWORD_PEPPER', null],
      ['BUOH_API_TOTP_KEY', null],
      ['BUOH_API_TOKEN_KEY', null],
    ]),
  },
};

/** Los servicios de Render, con su orden y sus variables. */
function renderServices() {
  return RENDER;
}

/** Las variables que da una unidad: las de Environment, las de sus archivos y las credenciales. */
function unitEnvironment(service) {
  const env = new Map();
  for (const value of service.get('Environment') ?? []) {
    const [name, ...rest] = value.split('=');
    env.set(name, rest.join('='));
  }
  for (const file of service.get('EnvironmentFile') ?? []) {
    assert.equal(file, '/etc/buoh-produccion/api.env');
    // preparar.sh escribe ahí solo el origen público.
    env.set('BUOH_API_ORIGIN', 'https://<IPv4 del VPS>');
  }
  for (const value of service.get('LoadCredentialEncrypted') ?? []) {
    const [name, path] = value.split(':');
    env.set(name, `credencial ${path}`);
  }
  return env;
}

/** Las credenciales que crea preparar.sh, por los arrays y los nombres fijos del script. */
function preparedCredentials() {
  const script = read('infra/vps-produccion/preparar.sh');
  const array = (name) =>
    new RegExp(`^readonly ${name}=\\(([^)]*)\\)$`, 'mu').exec(script)?.[1].split(' ') ?? [];
  return new Set([
    ...array('POSTGRES').map((name) => `postgres-${name}`),
    ...[...array('TOKENS'), 'ensayo'].flatMap((name) => [`r2-${name}-id`, `r2-${name}-secreto`]),
    ...array('VIGILANCIAS').map((name) => `hc-${name}`),
    'r2-endpoint',
    'copias-clave',
    'api-password-pepper',
    'api-totp-key',
    'api-token-key',
    'api-motor-ips',
    // La credencial dueña de Render, temporal, de preparar.sh --render (ADR-0028 §8 y §12).
    'render-dueno',
    // Las del motor de señales, de su función senales (PR 4 de ADR-0026 §13).
    'postgres-senales',
    'r2-senales-id',
    'r2-senales-secreto',
  ]);
}

test('cada servicio lleva el aislamiento del VPS del motor y su propio usuario', () => {
  for (const name of SERVICES) {
    const service = parseUnit(name).get('Service');
    assert.ok(service !== undefined, name);
    if (name in OTHERS) {
      continue;
    }
    for (const [key, value] of Object.entries(ISOLATION)) {
      // El actualizador deja el código que arma legible para los demás usuarios de buoh.
      const expected = name === 'buoh-actualizar@.service' && key === 'UMask' ? '0022' : value;
      assert.equal(one(service, key), expected, `${name}: ${key}`);
    }
    assert.equal(one(service, 'Group'), one(service, 'User'), `${name}: su propio grupo`);
    assert.notEqual(one(service, 'User'), 'root', name);
    assert.ok(service.has('MemoryMax'), `${name}: MemoryMax`);
    // Node compila en memoria (V8).
    assert.equal(service.has('MemoryDenyWriteExecute'), false, name);
  }
  const copias = parseUnit('buoh-copias@.service').get('Service');
  assert.equal(one(copias, 'User'), 'postgres');
  assert.equal(one(copias, 'RemoveIPC'), 'no');
  assert.equal(one(copias, 'ProtectSystem'), 'strict');
  assert.equal(one(copias, 'NoNewPrivileges'), 'yes');
  assert.equal(parseUnit('buoh-reiniciar.service').get('Service').has('User'), false);
});

test('la captura, las operaciones y la API corren la orden de Render, con su memoria y su minuto de parada', () => {
  const render = renderServices();
  for (const [name, { unit, user }] of Object.entries(MUDADOS)) {
    const service = parseUnit(unit).get('Service');
    assert.equal(one(service, 'User'), user, unit);
    assert.equal(one(service, 'WorkingDirectory'), '/var/lib/buoh-produccion/actual', unit);
    const start = render[name]?.start;
    assert.ok(typeof start === 'string' && start.startsWith('node '), name);
    assert.equal(
      one(service, 'ExecStart'),
      `${ARRANCAR} ${NODE} ${start.slice('node '.length)}`,
      `${unit}: la orden de ${name}`,
    );
    // El plan Starter de Render, sin intercambio, y el minuto de maxShutdownDelaySeconds.
    assert.equal(one(service, 'MemoryMax'), '512M', unit);
    assert.equal(one(service, 'MemorySwapMax'), '0', unit);
    assert.equal(one(service, 'TimeoutStopSec'), '60', unit);
    assert.equal(one(service, 'KillSignal'), 'SIGTERM', unit);
  }
  assert.equal(one(parseUnit('buoh-operaciones.service').get('Service'), 'Type'), 'oneshot');
  for (const unit of ['buoh-ingesta@.service', 'buoh-api.service']) {
    assert.equal(one(parseUnit(unit).get('Service'), 'Restart'), 'always', unit);
  }
});

test('reciben las mismas variables que sus servicios de Render, y solo BUOH_API_HOST y la contraseña de buoh_senales de más', () => {
  const render = renderServices();
  for (const [name, { unit, extra }] of Object.entries(MUDADOS)) {
    const env = unitEnvironment(parseUnit(unit).get('Service'));
    const expected = render[name].env;
    assert.deepEqual([...env.keys()].sort(), [...expected.keys(), ...extra].sort(), unit);
    for (const [key, value] of expected) {
      // El origen público es el del VPS (ADR-0028 §6); los demás valores fijos, los de Render, salvo
      // la base, que es la del VPS.
      if (value === null || key === 'BUOH_API_ORIGIN') {
        continue;
      }
      assert.equal(env.get(key), value, `${unit}: ${key}`);
    }
    for (const [key, value] of env) {
      if (/^BUOH_(?:DUENO_)?POSTGRES_(?:HOST|PORT|DB)$/u.test(key)) {
        assert.equal(
          value,
          { HOST: '127.0.0.1', PORT: '5432', DB: 'buoh' }[key.split('_').at(-1)],
          `${unit}: ${key}, la base del VPS`,
        );
      }
    }
  }
  assert.equal(
    unitEnvironment(parseUnit('buoh-operaciones.service').get('Service')).get(
      'BUOH_DUENO_POSTGRES_USER',
    ),
    'buoh',
  );
  assert.equal(
    unitEnvironment(parseUnit('buoh-api.service').get('Service')).get('BUOH_API_HOST'),
    '127.0.0.1',
  );
});

test('el motor de señales: su unidad con dos instancias, solo PostgreSQL y R2, su rol y su token de solo lectura, sin arrancarlo (PR 4 de ADR-0026 §13)', () => {
  const unit = parseUnit('buoh-senales@.service');
  const service = unit.get('Service');
  assert.equal(one(service, 'User'), 'buoh-senales');
  assert.equal(one(service, 'WorkingDirectory'), '/var/lib/buoh-produccion/actual');
  assert.equal(one(service, 'Type'), 'exec');
  assert.equal(one(service, 'Restart'), 'always');
  // El Starter de Render, sin intercambio, y el minuto de parada, como los demás (ADR-0028 §4).
  assert.equal(one(service, 'MemoryMax'), '512M');
  assert.equal(one(service, 'MemorySwapMax'), '0');
  assert.equal(one(service, 'TimeoutStopSec'), '60');
  assert.equal(one(service, 'KillSignal'), 'SIGTERM');
  assert.equal(one(unit.get('Install'), 'WantedBy'), 'multi-user.target');
  const env = unitEnvironment(service);
  for (const [key, value] of Object.entries({
    BUOH_DEPLOYMENT_ENVIRONMENT: 'production',
    BUOH_POSTGRES_HOST: '127.0.0.1',
    BUOH_POSTGRES_PORT: '5432',
    BUOH_POSTGRES_DB: 'buoh',
    BUOH_POSTGRES_USER: 'buoh_senales',
    BUOH_POSTGRES_SSLMODE: 'require',
    BUOH_S3_REGION: 'auto',
    BUOH_S3_BUCKET: 'buoh-captura',
    BUOH_POSTGRES_PASSWORD: `credencial ${CREDENCIALES}postgres-senales.cred`,
    BUOH_S3_ENDPOINT: `credencial ${CREDENCIALES}r2-endpoint.cred`,
    BUOH_S3_ACCESS_KEY_ID: `credencial ${CREDENCIALES}r2-senales-id.cred`,
    BUOH_S3_SECRET_ACCESS_KEY: `credencial ${CREDENCIALES}r2-senales-secreto.cred`,
  })) {
    assert.equal(env.get(key), value, key);
  }
  // Ninguna dirección de Deriv ni de un bróker: la configuración del motor no las admite.
  assert.deepEqual(
    [...env.keys()].filter((key) => !/^BUOH_(?:DEPLOYMENT_ENVIRONMENT|POSTGRES_|S3_)/u.test(key)),
    [],
  );
  // La contraseña la recibe también buoh-operaciones, que crea el rol.
  assert.equal(
    unitEnvironment(parseUnit('buoh-operaciones.service').get('Service')).get(
      'BUOH_SENALES_POSTGRES_PASSWORD',
    ),
    `credencial ${CREDENCIALES}postgres-senales.cred`,
  );
  const script = read('infra/vps-produccion/preparar.sh');
  assert.match(script, /^ {2}usuario buoh-senales$/mu);
  const senales = /^senales\(\) \{\n([\s\S]*?)\n\}$/mu.exec(script)?.[1] ?? '';
  assert.match(senales, /\|\| generar postgres-senales$/mu);
  assert.match(senales, /^ {2}token_r2 senales$/mu);
  assert.match(senales, /fallo "cada uso tiene su propio token de R2\."/u);
  assert.match(script, /^credenciales\nsenales\nensayo\nrender\nunidades$/mu);
  // preparar.sh no lo activa ni lo arranca: lo hace el agente (runbook, «El motor de señales»).
  assert.doesNotMatch(script, /systemctl (?:enable|start|restart)[^\n]*buoh-senales/u);
  assert.match(
    read('infra/vps-produccion/vigilar.sh'),
    /systemctl is-enabled --quiet buoh-senales@1\.service 2>\/dev\/null &&\n {4}! systemctl is-active --quiet buoh-senales@1\.service buoh-senales@2\.service; then/u,
  );
});

test('cada credencial de una unidad es una que crea preparar.sh, y las de Node llevan el nombre de su variable', () => {
  const prepared = preparedCredentials();
  for (const name of SERVICES) {
    const service = parseUnit(name).get('Service');
    for (const value of service.get('LoadCredentialEncrypted') ?? []) {
      const [id, path] = value.split(':');
      assert.ok(path.startsWith(CREDENCIALES) && path.endsWith('.cred'), `${name}: ${path}`);
      const file = path.slice(CREDENCIALES.length, -'.cred'.length);
      assert.ok(prepared.has(file), `${name}: ${file} no la crea preparar.sh`);
      if (one(service, 'ExecStart').startsWith(ARRANCAR)) {
        assert.match(id, /^BUOH_[A-Z0-9_]+$/u, `${name}: arrancar.sh la pasa a la variable ${id}`);
      } else {
        assert.equal(id, file, `${name}: ${id}`);
      }
    }
  }
  // Las contraseñas de los roles las genera el script, y cada token de R2 es distinto (ADR-0028 §8).
  const script = read('infra/vps-produccion/preparar.sh');
  assert.match(
    script,
    /^readonly POSTGRES=\(buoh ingesta api api-lectura salud agente publicacion lotes\)$/mu,
  );
  assert.match(
    script,
    /^readonly TOKENS=\(ingesta operaciones salud lotes api api-investigacion copias\)$/mu,
  );
  assert.match(
    script,
    /^readonly VIGILANCIAS=\(operaciones salud web copias sistema agente actualizador\)$/mu,
  );
  assert.match(script, /fallo "cada uso tiene su propio token de R2\."/u);
  assert.match(script, /systemd-creds encrypt --with-key=auto --name= - /u);
});

test('las vigilancias corren como buoh-vigilancia, cada una con su dirección y su calendario', () => {
  const vigilancias = {
    'buoh-vigilar-operaciones@.service': ['hc-operaciones', 'hc-salud'],
    'buoh-vigilar-web.service': ['hc-web'],
    'buoh-vigilar-sistema.service': ['hc-sistema'],
    'buoh-vigilar-agente.service': ['hc-agente'],
  };
  for (const [name, credentials] of Object.entries(vigilancias)) {
    const service = parseUnit(name).get('Service');
    assert.equal(one(service, 'User'), 'buoh-vigilancia', name);
    assert.deepEqual(
      (service.get('LoadCredentialEncrypted') ?? []).map((value) => value.split(':')[0]),
      credentials,
      name,
    );
  }
  const operaciones = parseUnit('buoh-operaciones.service');
  // Una unidad que nombran a la vez OnSuccess y OnFailure no recibe MONITOR_SERVICE_RESULT: systemd
  // la ve con dos orígenes («multiple trigger source candidates»), y vigilar-operaciones.mjs manda
  // entonces un fallo en cada ejecución, como en la mudanza del 2026-12-14. Cada caso, su instancia.
  assert.equal(one(operaciones.get('Unit'), 'OnSuccess'), 'buoh-vigilar-operaciones@exito.service');
  assert.equal(one(operaciones.get('Unit'), 'OnFailure'), 'buoh-vigilar-operaciones@fallo.service');
  assert.ok(!UNITS.includes('buoh-vigilar-operaciones.service'));
  const vigilar = parseUnit('buoh-vigilar-operaciones@.service').get('Service');
  assert.equal(one(vigilar, 'SupplementaryGroups'), 'systemd-journal');
  assert.equal(
    one(vigilar, 'ExecStart'),
    `${NODE} /usr/local/lib/buoh-produccion/vigilar-operaciones.mjs`,
  );
  assert.equal(
    unitEnvironment(vigilar).get('BUOH_OPERACIONES_SIMBOLOS'),
    renderServices()['buoh-operaciones'].env.get('BUOH_OPERACIONES_SIMBOLOS'),
    'los mismos símbolos que buoh-operaciones',
  );
  const calendars = {
    'buoh-operaciones.timer': '*:0/5',
    'buoh-vigilar-web.timer': '*:0/5',
    'buoh-vigilar-sistema.timer': 'hourly',
    'buoh-vigilar-agente.timer': '*:0/5',
    'buoh-copias-completa.timer': 'Sun *-*-* 05:00:00',
    'buoh-copias-diferencial.timer': 'Mon..Sat *-*-* 05:00:00',
    'buoh-reiniciar.timer': 'Sat *-*-* 04:00:00',
  };
  // El del actualizador cuenta desde su última vuelta (su prueba, más abajo).
  assert.deepEqual(
    UNITS.filter((name) => name.endsWith('.timer') && name !== 'buoh-actualizar.timer'),
    Object.keys(calendars).sort(),
  );
  for (const [name, calendar] of Object.entries(calendars)) {
    assert.equal(one(parseUnit(name).get('Timer'), 'OnCalendar'), calendar, name);
  }
  assert.equal(
    one(parseUnit('buoh-copias-completa.timer').get('Timer'), 'Unit'),
    'buoh-copias@full.service',
  );
  assert.equal(
    one(parseUnit('buoh-copias-diferencial.timer').get('Timer'), 'Unit'),
    'buoh-copias@diff.service',
  );
});

const AHORA = Date.parse('2026-12-14T22:30:00.000Z');
const paso = (sequence, serviceHealth, status = 'completed') => ({
  ms: AHORA - 60_000,
  mensaje: {
    event: 'operations_step',
    report: { report: { service_health: serviceHealth }, sequence },
    status,
    step: 'health',
  },
});
const cerrado = (symbol, msAntes, opensAt, waitMs = '60000') => ({
  ms: AHORA - msAntes,
  mensaje: { event: 'market_closed', opens_at_utc: opensAt, symbol, wait_ms: waitMs },
});
const SIMBOLOS = ['R_100', 'frxXAUUSD'];

test('la salud: healthy en cada símbolo, o el mercado cerrado según el último aviso de la captura', () => {
  const salud = (pasos, avisos = []) =>
    decidirSalud({ ahora: AHORA, avisos, pasos, simbolos: SIMBOLOS });
  const minutos = (n) => n * 60_000;
  const iso = (ms) => new Date(ms).toISOString();
  assert.deepEqual(salud([paso('R_100', 'healthy'), paso('frxXAUUSD', 'healthy')]), {
    bien: true,
    motivos: [],
  });
  const oroCerrado = [paso('R_100', 'healthy'), paso('frxXAUUSD', 'recovering')];
  // El oro cerrado hasta las 23:00: recovering no es un fallo.
  const reabre = '2026-12-14T23:00:00.000Z';
  assert.equal(salud(oroCerrado, [cerrado('frxXAUUSD', minutos(2), reabre)]).bien, true);
  // El fin de semana: un solo aviso, de hace 40 horas, que espera a la reapertura del domingo.
  assert.equal(
    salud(oroCerrado, [cerrado('frxXAUUSD', minutos(40 * 60), iso(AHORA + minutos(9 * 60)))]).bien,
    true,
  );
  // Tras la reapertura, 10 minutos para volver a conectar; después, un fallo.
  const reabrio = (hace) =>
    cerrado('frxXAUUSD', minutos(120), iso(AHORA - minutos(hace)), String(minutos(120 - hace)));
  assert.equal(salud(oroCerrado, [reabrio(9)]).bien, true);
  assert.deepEqual(salud(oroCerrado, [reabrio(11)]).motivos, ['frxXAUUSD: recovering']);
  // Sin la hora de apertura, cuenta la espera que anunció el aviso, con el mismo margen.
  assert.equal(salud(oroCerrado, [cerrado('frxXAUUSD', minutos(5), null, '60000')]).bien, true);
  assert.equal(salud(oroCerrado, [cerrado('frxXAUUSD', minutos(12), null, '60000')]).bien, false);
  // Solo cuenta el último aviso, el del mismo símbolo y de los últimos 7 días.
  assert.equal(
    salud(oroCerrado, [
      cerrado('frxXAUUSD', minutos(20), reabre),
      cerrado('frxXAUUSD', minutos(12), null, '1000'),
    ]).bien,
    false,
  );
  assert.equal(salud(oroCerrado, [cerrado('R_100', minutos(1), reabre)]).bien, false);
  assert.equal(
    salud(oroCerrado, [cerrado('frxXAUUSD', VENTANA_INGESTA_MS + 1, iso(AHORA + minutos(60)))])
      .bien,
    false,
  );
  // R_100 nunca cierra, pero la regla es la misma: degraded sin aviso es un fallo.
  assert.deepEqual(salud([paso('R_100', 'degraded'), paso('frxXAUUSD', 'healthy')]).motivos, [
    'R_100: degraded',
  ]);
  // Un símbolo sin informe, o con el paso fallido, es un fallo aunque su mercado esté cerrado.
  assert.deepEqual(
    salud([paso('R_100', 'healthy')], [cerrado('frxXAUUSD', 1000, reabre)]).motivos,
    ['frxXAUUSD: sin informe de salud'],
  );
  assert.deepEqual(
    salud(
      [paso('R_100', 'healthy'), paso('frxXAUUSD', null, 'failed')],
      [cerrado('frxXAUUSD', 1000, reabre)],
    ).motivos,
    ['frxXAUUSD: el paso de la salud falló'],
  );
  assert.deepEqual(salud([]).motivos, [
    'R_100: sin informe de salud',
    'frxXAUUSD: sin informe de salud',
  ]);
});

const rechazado = (symbol, msAntes, reason = 'catalog_exponent_not_supported') => ({
  ms: AHORA - msAntes,
  mensaje: { event: 'catalog_rejected', reason, symbol },
});

test('la salud: un catálogo de Deriv rechazado en las últimas 2 horas es un fallo, aunque dé healthy', () => {
  // Lo que pasó del 2026-12-22 al 2026-12-28: la captura seguía healthy con el catálogo anterior
  // de su log, y el corte semanal la dejó sin suscribirse (precisión del 2026-12-28 de ADR-0012 §7).
  const salud = (pasos, avisos = []) =>
    decidirSalud({ ahora: AHORA, avisos, pasos, simbolos: SIMBOLOS });
  const sanos = [paso('R_100', 'healthy'), paso('frxXAUUSD', 'healthy')];
  assert.deepEqual(salud(sanos, [rechazado('R_100', 60_000)]), {
    bien: false,
    motivos: ['R_100: catálogo de Deriv rechazado (catalog_exponent_not_supported)'],
  });
  // Cuenta el último aviso del símbolo, con su motivo; el de otro símbolo no.
  assert.deepEqual(
    salud(sanos, [
      rechazado('frxXAUUSD', 90 * 60_000, 'schema_validation_failed'),
      rechazado('frxXAUUSD', 30 * 60_000),
    ]).motivos,
    ['frxXAUUSD: catálogo de Deriv rechazado (catalog_exponent_not_supported)'],
  );
  // Pasadas las 2 horas sin otro rechazo, vuelve a estar bien; justo en el límite, todavía no.
  assert.equal(salud(sanos, [rechazado('R_100', VENTANA_CATALOGO_MS + 1)]).bien, true);
  assert.equal(salud(sanos, [rechazado('R_100', VENTANA_CATALOGO_MS)]).bien, false);
  // Un aviso de otro tipo o del futuro no cuenta.
  assert.equal(salud(sanos, [cerrado('R_100', 60_000, null)]).bien, true);
  assert.equal(salud(sanos, [rechazado('R_100', -60_000)]).bien, true);
  // Con el mercado cerrado, la salud no falla, pero el catálogo rechazado sí.
  const oroCerrado = [paso('R_100', 'healthy'), paso('frxXAUUSD', 'recovering')];
  assert.deepEqual(
    salud(oroCerrado, [
      cerrado('frxXAUUSD', 60_000, '2026-12-14T23:00:00.000Z'),
      rechazado('frxXAUUSD', 60_000),
    ]).motivos,
    ['frxXAUUSD: catálogo de Deriv rechazado (catalog_exponent_not_supported)'],
  );
  // Sin suscribirse, los dos motivos: primero la salud y después el catálogo.
  assert.deepEqual(
    salud([paso('R_100', 'paused'), paso('frxXAUUSD', 'healthy')], [rechazado('R_100', 1000)])
      .motivos,
    ['R_100: paused', 'R_100: catálogo de Deriv rechazado (catalog_exponent_not_supported)'],
  );
  assert.equal(catalogoRechazado([rechazado('R_100', 1000, 7)], 'R_100', AHORA), 'sin motivo');
  assert.equal(catalogoRechazado([], 'R_100', AHORA), null);
});

test('lee las líneas JSON del diario y los símbolos de BUOH_OPERACIONES_SIMBOLOS', () => {
  const texto = [
    JSON.stringify({
      MESSAGE: JSON.stringify({ event: 'operations_step' }),
      __REALTIME_TIMESTAMP: '1796000000000000',
    }),
    JSON.stringify({ MESSAGE: 'texto que no es JSON', __REALTIME_TIMESTAMP: '1796000000000001' }),
    JSON.stringify({ MESSAGE: [104, 105], __REALTIME_TIMESTAMP: '1796000000000002' }),
    'no es JSON',
    '',
  ].join('\n');
  assert.deepEqual(lineasDelDiario(texto), [
    { ms: 1_796_000_000_000, mensaje: { event: 'operations_step' } },
  ]);
  assert.deepEqual(simbolosDe('R_100,frxXAUUSD'), SIMBOLOS);
  assert.deepEqual(simbolosDe(' R_100 , '), ['R_100']);
  assert.deepEqual(simbolosDe(undefined), []);
});

test('del diario de la captura, «salud» lee los avisos del mercado cerrado y del catálogo rechazado', () => {
  // La captura los escribe como una línea JSON con `symbol` (runbook de ingesta, «Respuestas
  // pedidas» y «Mercado cerrado»); journalctl --grep usa PCRE2, que aquí hace lo mismo que RegExp.
  const argumentos = argumentosDeLosAvisos(AHORA);
  assert.deepEqual(argumentos.slice(0, 2), ['-u', 'buoh-ingesta@*.service']);
  assert.equal(
    argumentos[3],
    `--since=@${String(Math.floor((AHORA - VENTANA_INGESTA_MS) / 1000))}`,
  );
  const grep = argumentos.find((argumento) => argumento.startsWith('--grep='));
  assert.notEqual(grep, undefined);
  const patron = new RegExp((grep ?? '').slice('--grep='.length), 'u');
  for (const aviso of [
    { event: 'market_closed', opens_at_utc: null, symbol: 'R_100', wait_ms: '3600000' },
    { event: 'catalog_rejected', reason: 'catalog_exponent_not_supported', symbol: 'R_100' },
  ]) {
    assert.equal(patron.test(JSON.stringify(aviso)), true);
  }
  const reinicio = { event: 'ingest_capture_restart', reason: 'catalog_invalid', symbol: 'R_100' };
  assert.equal(patron.test(JSON.stringify(reinicio)), false);
});

test('journalctl con --grep y sin coincidencias es un diario vacío; sin permisos, un fallo', () => {
  // Lo que dio journalctl en el VPS el 2026-12-14 a las 14:07 (evidencia de la mudanza, «Las
  // vigilancias»): con --grep=market_closed y ninguna coincidencia, salida 1 y nada en stderr.
  const llamadas = [];
  const con = (resultado) => (programa, argumentos, opciones) => {
    llamadas.push({ argumentos, opciones, programa });
    return { error: undefined, signal: null, stderr: '', stdout: '', ...resultado };
  };
  const grep = ['-u', 'buoh-ingesta@*.service', '--grep=market_closed', '--since=@1796000000'];
  assert.equal(diario(grep, con({ status: 1 })), '');
  assert.deepEqual(llamadas[0].argumentos, ['--no-pager', '-o', 'json', ...grep]);
  assert.equal(llamadas[0].programa, 'journalctl');
  assert.equal(llamadas[0].opciones.encoding, 'utf8');
  assert.equal(llamadas[0].opciones.maxBuffer, 256 * 1024 * 1024);
  assert.equal(diario(grep, con({ status: 1, stderr: '\n' })), '');
  assert.equal(
    diario(grep, con({ status: 1, stdout: '-- No entries --\n' })),
    '-- No entries --\n',
  );
  assert.equal(diario(grep, con({ status: 0, stdout: '{"a":1}\n' })), '{"a":1}\n');
  const ejecucion = ['_SYSTEMD_INVOCATION_ID=0123456789abcdef0123456789abcdef'];
  assert.equal(diario(ejecucion, con({ status: 0, stdout: 'x' })), 'x');
  // Sin permisos, journalctl también sale con 1, pero lo dice en stderr.
  const permisos = 'No journal files were opened due to insufficient permissions.';
  assert.throws(() => diario(grep, con({ status: 1, stderr: `${permisos}\notra línea\n` })), {
    message: `journalctl salió con 1: ${permisos}`,
  });
  // Sin --grep, una salida 1 es un fallo aunque stderr esté vacío.
  assert.throws(() => diario(ejecucion, con({ status: 1 })), {
    message: 'journalctl salió con 1.',
  });
  assert.throws(() => diario(['-u', 'buoh-ingesta@*.service', '--since=@1'], con({ status: 1 })), {
    message: 'journalctl salió con 1.',
  });
  assert.throws(() => diario(grep, con({ status: 2 })), { message: 'journalctl salió con 2.' });
  assert.throws(() => diario(grep, con({ signal: 'SIGKILL', status: null })), {
    message: 'journalctl salió con la señal SIGKILL.',
  });
  const enoent = Object.assign(new Error('spawnSync journalctl ENOENT'), { code: 'ENOENT' });
  assert.throws(() => diario(grep, con({ error: enoent, status: null })), {
    message: 'journalctl falló (ENOENT).',
  });
});

test('Caddy pide el certificado de la IP con shortlived y pone siempre la dirección de la conexión', () => {
  const caddyfile = read('infra/vps-produccion/caddy/Caddyfile');
  assert.match(caddyfile, /^https:\/\/\{\$BUOH_IP\} \{$/mu);
  assert.match(caddyfile, /issuer acme \{\n\t+profile shortlived\n/u);
  assert.match(caddyfile, /^\tadmin off$/mu);
  assert.match(caddyfile, /^\timport buoh-api\.caddy$/mu);
  const proxy = read('infra/vps-produccion/caddy/buoh-api.caddy');
  assert.match(proxy, /^reverse_proxy 127\.0\.0\.1:10000 \{$/mu);
  assert.match(proxy, /^\theader_up CF-Connecting-IP \{remote_host\}$/mu);
  // El puerto de la API sin PORT (apps/api/src/config.ts) y el de Render.
  assert.match(read('apps/api/src/config.ts'), /^export const DEFAULT_PORT = 10_000;$/mu);
  // La versión del VPS es la que prueba CI.
  const version = /^readonly CADDY_VERSION=(\S+)$/mu.exec(
    read('infra/vps-produccion/preparar.sh'),
  )?.[1];
  assert.ok(version !== undefined);
  assert.ok(read('.github/workflows/verify.yml').includes(`caddy_${version}_linux_amd64.tar.gz`));
});

test('PostgreSQL escucha solo en localhost, con TLS, y pgBackRest cifra y no reanuda', () => {
  const conf = read('infra/vps-produccion/sistema/postgresql.conf');
  assert.match(conf, /^listen_addresses = 'localhost'$/mu);
  assert.match(conf, /^ssl = on$/mu);
  assert.match(conf, /^temp_file_limit = \S+$/mu);
  assert.doesNotMatch(conf, /^archive_mode/mu);
  const hba = read('infra/vps-produccion/sistema/pg_hba.conf')
    .split('\n')
    .filter((line) => line.trim() !== '' && !line.startsWith('#'))
    .map((line) => line.split(/\s+/u));
  assert.deepEqual(
    hba.map(([type, , , address]) => [type, type === 'local' ? null : address]),
    [
      ['local', null],
      ['local', null],
      ['hostnossl', '0.0.0.0/0'],
      ['hostnossl', '::/0'],
      ['hostssl', '127.0.0.1/32'],
      ['hostssl', '::1/128'],
    ],
  );
  assert.deepEqual(hba[0], ['local', 'all', 'postgres', 'peer']);
  assert.equal(hba[1].at(-1), 'reject');
  const copias = read('infra/vps-produccion/sistema/postgresql-copias.conf');
  assert.match(copias, /^archive_mode = on$/mu);
  assert.match(copias, /^archive_timeout = 60$/mu);
  // pgBackRest rechaza check y backup si archive_command no contiene «pgbackrest»
  // (checkArchiveCommand, en src/command/check/common.c): así falló comprobar-copias.sh el 2026-12-10.
  const comprobar = read('infra/vps-produccion/comprobar-copias.sh');
  for (const [name, text] of [
    ['postgresql-copias.conf', copias],
    ['comprobar-copias.sh', comprobar],
  ]) {
    const command = /^archive_command = '([^']*)'$/mu.exec(text)?.[1];
    assert.ok(
      command?.includes('/usr/local/lib/buoh-produccion/copias.sh') ||
        command?.includes('$LIB/copias.sh'),
      name,
    );
    // Un comentario de sh, separado de %p: «%p#pgbackrest» pasaría check y rompería la ruta del WAL.
    assert.ok(command.endsWith(' archivar %p # pgbackrest'), name);
  }
  const backrest = read('infra/vps-produccion/sistema/pgbackrest.conf');
  // En info, la línea «command begin» muestra el endpoint de R2, que también es secreto: salió así
  // en la pantalla el 2026-12-10.
  assert.match(backrest, /^log-level-console=(?:warn|error)$/mu);
  for (const line of [
    'repo1-s3-bucket=buoh-copias',
    'repo1-path=/pgbackrest',
    'repo1-cipher-type=aes-256-cbc',
    'repo1-retention-full=2',
    'resume=n',
    'lock-path=/run/buoh-copias/copias/bloqueos',
  ]) {
    assert.match(backrest, new RegExp(`^${line.replaceAll('.', '\\.')}$`, 'mu'), line);
  }
  const options = backrest.split('\n').filter((line) => !line.startsWith('#'));
  assert.equal(
    options.some((line) => /^repo1-(?:s3-key|s3-key-secret|cipher-pass|s3-endpoint)=/u.test(line)),
    false,
    'sin secretos',
  );
  // Los prefijos que comprueba comprobar-copias.sh están bajo repo1-path.
  assert.match(
    read('infra/vps-produccion/comprobar-copias.sh'),
    /^readonly PREFIJOS=\(pgbackrest\/archive\/buoh\/1 pgbackrest\/backup\/buoh\/2\)$/mu,
  );
});

test('SSH solo con llave para el propietario y el agente, con aviso, y el cortafuegos con 22, 80 y 443', () => {
  const script = read('infra/vps-produccion/preparar.sh');
  for (const line of [
    'AuthenticationMethods publickey',
    'PasswordAuthentication no',
    'KbdInteractiveAuthentication no',
    'PermitRootLogin no',
    'UsePAM yes',
    'AllowUsers $SUDO_USER agente',
  ]) {
    assert.ok(script.includes(`\n${line}\n`), line);
  }
  assert.ok(
    script.includes(
      "'session required pam_exec.so quiet /usr/local/lib/buoh-produccion/vigilar.sh entrada'",
    ),
  );
  assert.match(script, /PerSourcePenalties está apagado/u);
  assert.deepEqual(
    [...script.matchAll(/^ {2}ufw allow (\S+)$/gmu)].map((match) => match[1]),
    ['22/tcp', '80/tcp', '443/tcp'],
  );
  assert.match(script, /^agente ALL=\(ALL:ALL\) NOPASSWD: ALL$/mu);
  // Solo arrancan Caddy, las vigilancias que no dependen de buoh y el actualizador, que solo
  // despliega lo que está en marcha: lo demás, en la mudanza.
  assert.deepEqual(
    [...script.matchAll(/systemctl enable --now (.+)$/gmu)].map((match) => match[1]),
    [
      'buoh-vigilar-sistema.timer buoh-vigilar-agente.timer buoh-reiniciar.timer',
      'buoh-actualizar.timer',
    ],
  );
  const upgrades = read('infra/vps-produccion/sistema/unattended-upgrades.conf');
  assert.match(upgrades, /"postgresql-";\n\t"caddy";/u);
  assert.match(upgrades, /Automatic-Reboot "false"/u);
});

test('arrancar.sh pasa cada credencial a su variable y el commit de la versión a BUOH_GIT_COMMIT', () => {
  const carpeta = mkdtempSync(join(tmpdir(), 'buoh-arrancar-'));
  try {
    const credenciales = join(carpeta, 'credenciales');
    const version = join(carpeta, 'a'.repeat(40));
    mkdirSync(credenciales);
    mkdirSync(version);
    writeFileSync(join(credenciales, 'BUOH_PRUEBA_PASSWORD'), 'sintetica-0123');
    const salida = execFileSync(
      join(vps, 'arrancar.sh'),
      [
        process.execPath,
        '-p',
        'process.env.BUOH_PRUEBA_PASSWORD + " " + process.env.BUOH_GIT_COMMIT',
      ],
      {
        cwd: version,
        encoding: 'utf8',
        env: { CREDENTIALS_DIRECTORY: credenciales, PATH: process.env.PATH },
      },
    );
    assert.equal(salida.trim(), `sintetica-0123 ${'a'.repeat(40)}`);
    // Fuera de una versión no hay commit, y una credencial sin nombre de variable se rechaza.
    const sinVersion = execFileSync(
      join(vps, 'arrancar.sh'),
      [process.execPath, '-p', 'String(process.env.BUOH_GIT_COMMIT)'],
      { cwd: carpeta, encoding: 'utf8', env: { PATH: process.env.PATH } },
    );
    assert.equal(sinVersion.trim(), 'undefined');
    writeFileSync(join(credenciales, 'hc-web'), 'x');
    const rechazada = spawnSync(join(vps, 'arrancar.sh'), ['/bin/true'], {
      cwd: version,
      encoding: 'utf8',
      env: { CREDENTIALS_DIRECTORY: credenciales, PATH: process.env.PATH },
    });
    assert.equal(rechazada.status, 2);
    assert.doesNotMatch(rechazada.stderr, /sintetica/u);
  } finally {
    rmSync(carpeta, { force: true, recursive: true });
  }
});

test('preparar.sh guarda lo que lee sin eco, también desde pedir y token_r2', () => {
  // Las funciones del script, sin ejecutarlo, con cifrar y fallo de prueba: cada valor pedido llega
  // entero a cifrar, por su entrada estándar.
  const script = read('infra/vps-produccion/preparar.sh');
  const funcion = (name) => {
    const match = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, 'mu').exec(script);
    assert.ok(match !== null, name);
    return match[0];
  };
  const programa = [
    'set -euo pipefail',
    funcion('leer_secreto'),
    funcion('pedir'),
    funcion('token_r2'),
    'cifrar() { printf "%s=%s\\n" "$1" "$(cat)"; }',
    'fallo() { printf "fallo: %s\\n" "$*"; exit 1; }',
    'pedir r2-endpoint "Endpoint" "^https://[a-z0-9.]+$"',
    'token_r2 ingesta',
    'printf "id=%s\\n" "$identificador"',
  ].join('\n');
  const result = spawnSync('bash', ['-c', programa], {
    encoding: 'utf8',
    input: 'https://r2.example\nABCDEF0123456789\nsecretoSintetico0123\n',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    'r2-endpoint=https://r2.example\nr2-ingesta-id=ABCDEF0123456789\nr2-ingesta-secreto=secretoSintetico0123\nid=ABCDEF0123456789\n',
  );
});

test('repetir preparar.sh solo reinicia lo que cambió, y --agente solo añade la llave', () => {
  const script = read('infra/vps-produccion/preparar.sh');
  const instalar = /^instalar\(\) \{\n[\s\S]*?\n\}$/mu.exec(script)?.[0];
  assert.ok(instalar !== undefined);
  const carpeta = mkdtempSync(join(tmpdir(), 'buoh-instalar-'));
  try {
    writeFileSync(join(carpeta, 'origen'), 'a\n');
    const programa = [
      'set -euo pipefail',
      instalar,
      'cambiado=no; instalar -m 0644 origen destino; printf "%s " "$cambiado"',
      'cambiado=no; instalar -m 0644 origen destino; printf "%s " "$cambiado"',
      'printf "b\\n" >origen; cambiado=no; instalar -m 0644 origen destino; printf "%s" "$cambiado"',
    ].join('\n');
    const result = spawnSync('bash', ['-c', programa], { cwd: carpeta, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'si no si');
  } finally {
    rmSync(carpeta, { force: true, recursive: true });
  }
  for (const servicio of [
    'postgresql@18-main.service',
    'systemd-journald.service',
    'caddy.service',
  ]) {
    const reinicios = script
      .split('\n')
      .filter((line) => line.includes(`systemctl restart ${servicio}`));
    assert.equal(reinicios.length, 1, servicio);
  }
  assert.match(script, /if \[ "\$cambiado" = si \]; then\n {4}systemctl restart systemd-journald/u);
  assert.match(script, /--no-upgrade/u);
  // --agente va solo: con otra opción, el script para antes de hacer nada, también sin sudo.
  const junto = spawnSync(join(vps, 'preparar.sh'), ['--agente', '--ensayo'], { encoding: 'utf8' });
  assert.equal(junto.status, 1);
  assert.match(junto.stderr, /--agente va solo/u);
  assert.match(
    script,
    /if \[ "\$pedir_agente" = si \]; then\n[\s\S]*?\n {2}llave_agente\n {2}exit 0\nfi\npaquetes\n/u,
  );
});

test('copias.sh: cada destino con su bucket y sus bloqueos, y borrar solo la stanza del ensayo', () => {
  const script = read('infra/vps-produccion/copias.sh');
  const funcion = (name) => {
    const match = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, 'mu').exec(script);
    assert.ok(match !== null, name);
    return match[0];
  };
  const carpeta = mkdtempSync(join(tmpdir(), 'buoh-copias-'));
  try {
    for (const [nombre, valor] of Object.entries({
      clave: 'claveSintetica',
      endpoint: 'https://r2.example',
      id: 'idSintetico',
      secreto: 'secretoSintetico',
    })) {
      writeFileSync(join(carpeta, nombre), valor);
    }
    // Un pgbackrest de prueba que anota sus argumentos, el bucket y los bloqueos que recibe, y
    // falla en stanza-delete si se le pide.
    writeFileSync(
      join(carpeta, 'pgbackrest'),
      `#!/bin/sh\nprintf '%s|%s|%s\\n' "$*" "$PGBACKREST_REPO1_S3_BUCKET" "$PGBACKREST_LOCK_PATH" >>'${join(carpeta, 'llamadas')}'\ncase "$*" in *stanza-delete*) [ -z "$FALLA" ] ;; esac\n`,
      { mode: 0o755 },
    );
    const programa = (falla) =>
      [
        'set -euo pipefail',
        `destino=ensayo; carpeta='${carpeta}'`,
        'fallo() { printf "fallo: %s\\n" "$*" >&2; exit 1; }',
        funcion('leer'),
        funcion('entorno'),
        funcion('eliminar'),
        falla ? 'export FALLA=si' : ':',
        'eliminar',
      ].join('\n');
    const bien = spawnSync('bash', ['-c', programa(false)], {
      encoding: 'utf8',
      env: { PATH: `${carpeta}:${process.env.PATH}` },
    });
    assert.equal(bien.status, 0, bien.stderr);
    const bloqueos = join(carpeta, 'bloqueos');
    assert.equal(
      readFileSync(join(carpeta, 'llamadas'), 'utf8'),
      `--stanza=buoh stop|buoh-ensayo|${bloqueos}\n--stanza=buoh stanza-delete --force|buoh-ensayo|${bloqueos}\n`,
    );
    rmSync(join(carpeta, 'llamadas'));
    const falla = spawnSync('bash', ['-c', programa(true)], {
      encoding: 'utf8',
      env: { PATH: `${carpeta}:${process.env.PATH}` },
    });
    assert.equal(falla.status, 1);
    // Si stanza-delete falla, start quita el «stop», que solo es de los bloqueos del ensayo.
    assert.match(
      readFileSync(join(carpeta, 'llamadas'), 'utf8'),
      /\n--stanza=buoh start\|buoh-ensayo\|/u,
    );
  } finally {
    rmSync(carpeta, { force: true, recursive: true });
  }
  // borrar, como root, no deja credenciales en /run/buoh-copias/ensayo/, salga bien o mal: con id,
  // install, chown, systemd-creds y runuser de prueba, y la carpeta en un directorio temporal.
  for (const fallo of [false, true]) {
    const raiz = mkdtempSync(join(tmpdir(), 'buoh-borrar-'));
    try {
      const falsos = join(raiz, 'bin');
      mkdirSync(falsos);
      const falso = (nombre, cuerpo) =>
        writeFileSync(join(falsos, nombre), `#!/bin/sh\n${cuerpo}\n`, { mode: 0o755 });
      falso('id', 'echo 0');
      falso('chown', ':');
      falso('systemd-creds', "printf 'x'");
      falso('install', 'for a; do case $a in -*|0*|postgres) ;; *) mkdir -p "$a" ;; esac; done');
      falso('runuser', fallo ? 'exit 1' : 'exit 0');
      const programa = [
        'set -euo pipefail',
        `destino=ensayo; RUN='${raiz}/run'; carpeta='${raiz}/run/ensayo'; CREDENCIALES='${raiz}/cred'`,
        'fallo() { printf "fallo: %s\\n" "$*" >&2; exit 1; }',
        'aviso() { :; }',
        funcion('descifrar'),
        funcion('preparar'),
        funcion('borrar'),
        'borrar',
      ].join('\n');
      const result = spawnSync('bash', ['-c', programa], {
        encoding: 'utf8',
        env: { PATH: `${falsos}:${process.env.PATH}` },
      });
      assert.equal(result.status, fallo ? 1 : 0, result.stderr);
      assert.deepEqual(
        readdirSync(join(raiz, 'run')),
        [],
        `sin credenciales (falla: ${String(fallo)})`,
      );
    } finally {
      rmSync(raiz, { force: true, recursive: true });
    }
  }
  // borrar no toca buoh-copias, y la configuración de producción usa los bloqueos de su destino.
  const copias = spawnSync(join(vps, 'copias.sh'), ['copias', 'borrar'], { encoding: 'utf8' });
  assert.equal(copias.status, 1);
  assert.match(copias.stderr, /borrar solo borra la stanza de buoh-ensayo/u);
  assert.match(script, /^ {2}export PGBACKREST_LOCK_PATH=\$carpeta\/bloqueos$/mu);
});

test('la entrada por PAM solo avisa con la sesión que abre el agente', () => {
  // Sin red ni credenciales: las demás entradas salen con 0 antes de leer nada.
  for (const env of [
    { PAM_USER: 'ubuntu', PAM_TYPE: 'open_session' },
    { PAM_USER: 'agente', PAM_TYPE: 'close_session' },
    { PAM_USER: 'agente', PAM_TYPE: 'auth' },
  ]) {
    const result = spawnSync(join(vps, 'vigilar.sh'), ['entrada'], {
      encoding: 'utf8',
      env: { ...env, PATH: process.env.PATH },
    });
    assert.equal(result.status, 0, JSON.stringify(env));
  }
  const agente = spawnSync(join(vps, 'vigilar.sh'), ['entrada'], {
    encoding: 'utf8',
    env: { PAM_USER: 'agente', PAM_TYPE: 'open_session', PATH: process.env.PATH },
  });
  assert.notEqual(agente.status, 0, 'sin poder avisar, la sesión del agente no se abre');

  // Con un curl y un systemd-creds de prueba: primero la señal de bien, después la de fallo, para
  // que Healthchecks.io avise también si la vigilancia ya estaba en fallo.
  const carpeta = mkdtempSync(join(tmpdir(), 'buoh-entrada-'));
  try {
    const url = `https://hc-ping.com/${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`;
    writeFileSync(join(carpeta, 'systemd-creds'), `#!/bin/sh\nprintf '%s' '${url}'\n`, {
      mode: 0o755,
    });
    writeFileSync(join(carpeta, 'curl'), `#!/bin/sh\ncat >>'${join(carpeta, 'senales')}'\n`, {
      mode: 0o755,
    });
    const avisa = spawnSync(join(vps, 'vigilar.sh'), ['entrada'], {
      encoding: 'utf8',
      env: {
        PAM_USER: 'agente',
        PAM_TYPE: 'open_session',
        PATH: `${carpeta}:${process.env.PATH}`,
      },
    });
    assert.equal(avisa.status, 0, avisa.stderr);
    assert.equal(
      readFileSync(join(carpeta, 'senales'), 'utf8'),
      `url = "${url}"\nurl = "${url}/fail"\n`,
    );
  } finally {
    rmSync(carpeta, { force: true, recursive: true });
  }
});

/**
 * El `buildFilter` de cada servicio en `render-datos.yaml` hasta el PR 6 de ADR-0028 §15: sus rutas,
 * las que ignoraba y sus filtros de pnpm. El actualizador arma y despliega con lo mismo. Desde el PR
 * 5a de ADR-0025, `buoh-operaciones` y `buoh-api` suman `apps/backtest` y `packages/strategy-sdk`,
 * sin sus pruebas, porque la API depende de ellos para la réplica (ADR-0028 §11).
 */
const RENDER_BUILD_FILTERS = {
  'buoh-ingesta': {
    builds: ['@buoh/market-data-worker...'],
    paths: [
      'apps/market-data-worker/**',
      'packages/contracts/**',
      'packages/domain/**',
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      '.npmrc',
      '.node-version',
      'tsconfig.base.json',
    ],
    ignored: [
      'apps/market-data-worker/test/**',
      'apps/market-data-worker/integration/**',
      'packages/contracts/test/**',
      'packages/domain/test/**',
      '**/*.md',
    ],
  },
  'buoh-operaciones': {
    builds: ['@buoh/api...', '@buoh/market-data-worker...'],
    paths: [
      'apps/market-data-worker/**',
      'apps/api/**',
      'apps/backtest/**',
      'packages/contracts/**',
      'packages/domain/**',
      'packages/strategy-sdk/**',
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      '.npmrc',
      '.node-version',
      'tsconfig.base.json',
    ],
    ignored: [
      'apps/market-data-worker/test/**',
      'apps/market-data-worker/integration/**',
      'apps/api/test/**',
      'apps/api/integration/**',
      'apps/backtest/test/**',
      'packages/contracts/test/**',
      'packages/domain/test/**',
      'packages/strategy-sdk/test/**',
      '**/*.md',
    ],
  },
  'buoh-api': {
    builds: ['@buoh/api...', '@buoh/web...'],
    paths: [
      'apps/api/**',
      'apps/web/**',
      'apps/market-data-worker/**',
      'apps/backtest/**',
      'packages/contracts/**',
      'packages/design-system/**',
      'packages/domain/**',
      'packages/prototype-data/**',
      'packages/strategy-sdk/**',
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      '.npmrc',
      '.node-version',
      'tsconfig.base.json',
    ],
    ignored: [
      'apps/api/test/**',
      'apps/api/integration/**',
      'apps/web/test/**',
      'apps/market-data-worker/test/**',
      'apps/market-data-worker/integration/**',
      'apps/backtest/test/**',
      'packages/contracts/test/**',
      'packages/design-system/test/**',
      'packages/domain/test/**',
      'packages/prototype-data/test/**',
      'packages/strategy-sdk/test/**',
      '**/*.md',
    ],
  },
};

/** El `buildFilter` de un servicio de Render. */
function renderBuildFilter(name) {
  const filter = RENDER_BUILD_FILTERS[name];
  assert.ok(filter !== undefined, name);
  return filter;
}

test('el actualizador: su unidad, su calendario y su regla de polkit', () => {
  const service = parseUnit('buoh-actualizar@.service').get('Service');
  assert.equal(one(service, 'User'), 'buoh-actualizador');
  assert.equal(one(service, 'Type'), 'oneshot');
  assert.equal(
    one(service, 'ExecStart'),
    '/usr/bin/python3 /usr/local/lib/buoh-produccion/actualizador.py %i',
  );
  assert.deepEqual(service.get('LoadCredentialEncrypted'), [
    `hc-actualizador:${CREDENCIALES}hc-actualizador.cred`,
  ]);
  assert.equal(one(service, 'ReadWritePaths'), '/var/lib/buoh-produccion');
  const timer = parseUnit('buoh-actualizar.timer').get('Timer');
  assert.equal(one(timer, 'OnUnitInactiveSec'), '15min');
  assert.equal(one(timer, 'Unit'), 'buoh-actualizar@revisar.service');
  assert.equal(timer.has('OnCalendar'), false);

  // La regla de polkit, evaluada con cada usuario, unidad y orden.
  const rules = [];
  const polkit = { Result: { YES: 'yes', NOT_HANDLED: 'no' }, addRule: (rule) => rules.push(rule) };
  new Function('polkit', read('infra/vps-produccion/polkit/50-buoh-produccion.rules'))(polkit);
  assert.equal(rules.length, 1);
  const allowed = (user, unit, verb, id = 'org.freedesktop.systemd1.manage-units') =>
    rules[0]({ id, lookup: (key) => ({ unit, verb })[key] }, { user }) === 'yes';
  for (const unit of ['buoh-ingesta@1.service', 'buoh-ingesta@2.service']) {
    assert.ok(allowed('buoh-actualizador', unit, 'start'), unit);
    assert.ok(allowed('buoh-actualizador', unit, 'stop'), unit);
    assert.equal(allowed('buoh-actualizador', unit, 'restart'), false, unit);
  }
  // El motor de señales se turna como la captura (PR 4 de ADR-0026 §13).
  for (const unit of ['buoh-senales@1.service', 'buoh-senales@2.service']) {
    assert.ok(allowed('buoh-actualizador', unit, 'start'), unit);
    assert.ok(allowed('buoh-actualizador', unit, 'stop'), unit);
    assert.equal(allowed('buoh-actualizador', unit, 'restart'), false, unit);
  }
  assert.ok(allowed('buoh-actualizador', 'buoh-api.service', 'restart'));
  for (const [user, unit, verb, id] of [
    ['buoh-actualizador', 'buoh-api.service', 'stop'],
    ['buoh-actualizador', 'buoh-ingesta@3.service', 'start'],
    ['buoh-actualizador', 'buoh-senales@3.service', 'start'],
    ['buoh-actualizador', 'buoh-senales.service', 'start'],
    ['buoh-senales', 'buoh-senales@1.service', 'start'],
    ['buoh-actualizador', 'buoh-operaciones.service', 'start'],
    ['buoh-actualizador', 'postgresql.service', 'restart'],
    [
      'buoh-actualizador',
      'buoh-api.service',
      'restart',
      'org.freedesktop.systemd1.manage-unit-files',
    ],
    ['buoh-api', 'buoh-api.service', 'restart'],
    ['agente', 'buoh-ingesta@1.service', 'start'],
  ]) {
    assert.equal(allowed(user, unit, verb, id), false, `${user} ${verb} ${unit}`);
  }

  const script = read('infra/vps-produccion/preparar.sh');
  assert.match(script, /^ {2}usuario buoh-actualizador$/mu);
  assert.match(script, /"\$aqui\/actualizador\.py"/u);
  assert.match(script, /"\$aqui\/polkit\/50-buoh-produccion\.rules" \/etc\/polkit-1\/rules\.d\//u);
  assert.match(script, /readonly PNPM_SHA256=[0-9a-f]{64}$/mu);
  assert.match(
    script,
    /install -d -m 0755 -o buoh-actualizador -g buoh-actualizador "\$PRODUCCION" "\$PRODUCCION\/versiones"/u,
  );
});

/**
 * Lo que el actualizador arma además de lo que tenía Render: las migraciones de `buoh_senales`, que
 * aplican las operaciones, y el motor de señales entero, que nunca estuvo en Render (PR 4 de
 * ADR-0026 §13).
 */
const VPS_PATHS = { operaciones: ['apps/signal-engine/migrations/'] };
const VPS_BUILDS = ['@buoh/signal-engine...'];

test('el actualizador arma y despliega cada servicio con el buildFilter de Render, y pasa sus pruebas', () => {
  const dump = spawnSync(
    'python3',
    [
      '-c',
      'import json, actualizador as a; print(json.dumps({"services": a.SERVICES, "filters": a.FILTERS}))',
    ],
    { cwd: vps, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
  );
  assert.equal(dump.status, 0, dump.stderr);
  const { services, filters } = JSON.parse(dump.stdout);
  const glob = (path) => (path.endsWith('/**') ? path.slice(0, -2) : path);
  const builds = new Set();
  for (const [name, render] of Object.entries({
    ingesta: 'buoh-ingesta',
    operaciones: 'buoh-operaciones',
    api: 'buoh-api',
  })) {
    const filter = renderBuildFilter(render);
    // Sin render-datos.yaml, que era de Render; el actualizador no despliega ningún .md.
    const paths = filter.paths.map(glob);
    const root = paths.indexOf('package.json');
    paths.splice(root, 0, ...(VPS_PATHS[name] ?? []));
    assert.deepEqual(services[name][0], paths, name);
    assert.deepEqual(
      services[name][1],
      filter.ignored.filter((path) => path !== '**/*.md').map(glob),
      name,
    );
    assert.ok(filter.ignored.includes('**/*.md'), name);
    filter.builds.forEach((item) => builds.add(item));
  }
  VPS_BUILDS.forEach((item) => builds.add(item));
  assert.deepEqual([...filters].sort(), [...builds].sort());
  assert.ok('senales' in services);

  const pruebas = spawnSync('python3', ['-m', 'unittest', '-q', 'test_actualizador'], {
    cwd: vps,
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  assert.equal(pruebas.status, 0, pruebas.stderr);
});

const MUDANZA = join(vps, 'mudanza.sh');
const mudanza = (...args) => execFileSync(MUDANZA, args, { encoding: 'utf8' });

test('mudanza.sh: el cerrojo retiene la clave de cada secuencia de LOG_SEQUENCES, la del código', () => {
  // Los nombres y las raíces de sus esquemas, de successive-logs.ts.
  const source = read('apps/market-data-worker/src/successive-logs.ts');
  const sequences = [
    ...source.matchAll(/^ {2}name: '([^']+)',\n(?:.*\n)*? {2}schemaStem: '([^']+)',/gmu),
  ].map((match) => [match[1], match[2]]);
  const order =
    /^export const LOG_SEQUENCES[^\n]*Object\.freeze\(\[([^\]]+)\]/mu.exec(source)?.[1] ?? '';
  assert.equal(order.split(',').filter((name) => name.trim() !== '').length, sequences.length);
  const script = read('infra/vps-produccion/mudanza.sh');
  const listed = [...script.matchAll(/^ {2}([A-Za-z0-9_]+):([a-z0-9_]+):(vivo|lotes)$/gmu)];
  assert.deepEqual(
    listed.map((match) => [match[1], match[2]]),
    sequences,
  );
  for (const match of listed) {
    const live = ['R_100', 'frxXAUUSD'].includes(match[1]);
    assert.equal(match[3], live ? 'vivo' : 'lotes', match[1]);
  }
  // La fórmula de sourceLockKey y sequenceLockKey, aparte del script.
  const key = (name) =>
    BigInt.asIntN(64, createHash('sha256').update(name, 'utf8').digest().readBigUInt64BE(0));
  const expected = sequences.map(([name]) => {
    const lock =
      name === 'R_100' ? 'buoh:source-log:deriv_options' : `buoh:source-log:deriv_options:${name}`;
    return `${name} ${key(lock)}`;
  });
  const lines = mudanza('claves').trim().split('\n');
  assert.deepEqual(lines, expected);
  // Los vectores de source-lock.test.ts, calculados con hashlib.
  assert.ok(lines.includes('R_100 -3598305319908194316'));
  assert.ok(lines.includes('frxXAUUSD -3474799499284759871'));
  assert.match(
    read('apps/market-data-worker/src/deriv/profile.ts'),
    /DERIV_SOURCE = 'deriv_options'/u,
  );
});

test('mudanza.sh: las unidades del ensayo usan buoh_ensayo, y ningún token que escriba en buoh-captura', () => {
  const units = {
    'buoh-ingesta@.service': 'escribe',
    'buoh-operaciones.service': 'escribe',
    'buoh-operaciones.timer': 'calendario',
    'buoh-api.service': 'lee',
  };
  for (const [name, kind] of Object.entries(units)) {
    const production = read(`infra/vps-produccion/systemd/${name}`)
      .replace(/\n\[Install\][\s\S]*$/u, '')
      .replace(/\n+$/u, '')
      .split('\n');
    const ensayo = mudanza('unidad-ensayo', join(vps, 'systemd', name))
      .replace(/\n+$/u, '')
      .split('\n');
    const text = ensayo.join('\n');
    assert.doesNotMatch(
      text,
      /r2-(?:ingesta|operaciones|salud|lotes)-|\/hc-|^On(?:Success|Failure)=|^\[Install\]/mu,
      name,
    );
    assert.doesNotMatch(text, /_POSTGRES_DB=buoh$/mu, name);
    if (kind !== 'calendario') {
      assert.match(text, /^Environment=BUOH_(?:DUENO_)?POSTGRES_DB=buoh_ensayo$/mu, name);
    }
    if (kind === 'escribe') {
      assert.doesNotMatch(text, /buoh-captura/u, name);
      assert.match(text, /r2-ensayo-id\.cred$/mu, name);
    }
    if (kind === 'lee') {
      // La API lee lo publicado con sus tokens de solo lectura.
      assert.match(text, /^Environment=BUOH_API_S3_BUCKET=buoh-captura$/mu);
      assert.match(text, /r2-api-id\.cred$/mu);
    }
    // Lo demás, la orden, el usuario, los límites y el aislamiento, igual que en producción.
    const changed =
      /^(?:Description|Environment=BUOH_(?:DUENO_)?POSTGRES_DB|Environment=BUOH_[A-Z_]*S3_BUCKET|LoadCredentialEncrypted=BUOH_[A-Z_]*S3_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY)|On(?:Success|Failure))=?/u;
    const kept = production.filter((line) => !changed.test(line));
    assert.deepEqual(
      ensayo.filter((line) => !changed.test(line)),
      kept,
      name,
    );
  }
  assert.throws(() => mudanza('unidad-ensayo', join(vps, 'systemd', 'buoh-copias@.service')));
  // «ensayo arrancar» escribe cada una en /run, sin activarla, y la comprueba antes.
  const script = read('infra/vps-produccion/mudanza.sh');
  assert.match(script, /^readonly EFIMERAS=\/run\/systemd\/system$/mu);
  assert.match(script, /comprobar_ensayo "\$destino\.parcial"/u);
});

test('mudanza.sh: copiar y quitar se niegan con un escritor en marcha, y el cerrojo con su unidad', () => {
  const script = read('infra/vps-produccion/mudanza.sh');
  const writers = (name) =>
    new RegExp(`^readonly ${name}=\\(([^)]*)\\)$`, 'mu')
      .exec(script)?.[1]
      .split(/\s+/u)
      .filter((unit) => unit !== '') ?? [];
  // Cada escritor de la base buoh es una unidad del VPS: la captura, sus dos instancias.
  for (const unit of writers('ESCRITORES_BUOH')) {
    assert.ok(UNITS.includes(unit.replace(/@\d\./u, '@.')), unit);
  }
  assert.deepEqual(writers('ESCRITORES_BUOH').sort(), [
    'buoh-api.service',
    'buoh-ingesta@1.service',
    'buoh-ingesta@2.service',
    'buoh-operaciones.service',
    'buoh-operaciones.timer',
    'buoh-senales@1.service',
    'buoh-senales@2.service',
  ]);
  for (const order of ['copiar', 'quitar', 'latidos', 'devolver']) {
    const body =
      new RegExp(`^${order}\\(\\) \\{\\n([\\s\\S]*?)\\n\\}$`, 'mu').exec(script)?.[1] ?? '';
    assert.match(body, /^ {2}como_root$/mu, order);
    assert.match(body, /quieta (?:"\$(?:base|ENSAYO)"|buoh)$/mu, order);
  }
  // Volver atrás escribe en Render: solo con el cerrojo en el VPS y sin el de Render.
  assert.match(script, /systemctl is-active --quiet buoh-cerrojo@vps\.service \|\|/u);
  // Los roles de copiar con privilegios son los de ROLE_ATTRIBUTES (roles.ts), y Render con TLS
  // verificado (ADR-0018 §9).
  const roles = read('apps/market-data-worker/src/postgres/roles.ts');
  const attributes =
    /^const ROLE_ATTRIBUTES = \{\n([\s\S]*?)\n\} as const;$/mu.exec(roles)?.[1] ?? '';
  const constants = {
    ...Object.fromEntries(
      [...roles.matchAll(/^export const ([A-Z_]+_ROLE) = '([a-z_]+)'/gmu)].map((m) => [m[1], m[2]]),
    ),
  };
  const names = [...attributes.matchAll(/^ {2}\[([A-Za-z_.]+)\]:/gmu)].map((m) => m[1]);
  assert.equal(names.length, 10);
  const listed =
    /^readonly ROLES=\(([^)]*)\)$/mu.exec(script)?.[1].split(/\s+/u).filter(Boolean) ?? [];
  assert.equal(listed.length, names.length);
  const block = /^export const POSTGRES_ROLES = \{\n([\s\S]*?)\n\}/mu.exec(roles)?.[1] ?? '';
  for (const m of block.matchAll(/^ {2}([a-z]+): '([a-z_]+)',$/gmu)) {
    constants[`POSTGRES_ROLES.${m[1]}`] = m[2];
  }
  assert.deepEqual(names.map((name) => constants[name]).sort(), [...listed].sort());
  assert.match(script, /export PGSSLMODE=verify-full PGSSLROOTCERT=system /u);
  assert.doesNotMatch(script, /PGSSLMODE=require PGCONNECT_TIMEOUT=10 PGAPPNAME=buoh-mudanza/u);
  assert.match(script, /^GRANT buoh_dueno TO buoh WITH ADMIN TRUE, SET TRUE;$/mu);
  // Los errores de Render no salen: van al registro de root.
  assert.match(script, /^readonly REGISTRO=\/var\/log\/buoh-mudanza\.log$/mu);
  assert.match(
    script,
    /pg_dump --format=custom --no-owner "\$\{argumentos\[@\]\}" 2>>"\$REGISTRO"/u,
  );
  // La copia entera, solo a buoh_ensayo, sin las extensiones de Render ni privilegios: el ensayo del
  // 2026-12-12 falló con pg_stat_statements, y con privilegios, con los de ALTER DEFAULT PRIVILEGES
  // FOR ROLE postgres (PR 4 de ADR-0028 §15).
  const copy = /^copiar\(\) \{\n([\s\S]*?)\n\}$/mu.exec(script)?.[1] ?? '';
  assert.match(
    copy,
    /^ {4}\[ "\$base" = "\$ENSAYO" \] \|\| fallo "la base buoh se copia por esquemas/mu,
  );
  assert.match(
    copy,
    /^ {2}local base=\$\{1:-\} esquema argumentos=\(\) inicio estados acl=--no-acl entera=no$/mu,
  );
  assert.match(
    copy,
    /^ {4}argumentos\+=\(--exclude-schema=public '--exclude-extension=\*'\)\n {4}entera=si\n {2}fi$/mu,
  );
  assert.match(copy, /^ {2}if \[ "\$entera" = si \]; then\n {4}# /mu);
  assert.doesNotMatch(copy.split('if [ "$entera" = si ]')[1].split('elif')[0], /acl=/u);
  const service = parseUnit('buoh-cerrojo@.service').get('Service');
  assert.equal(one(service, 'ExecStart'), '/usr/local/lib/buoh-produccion/mudanza.sh cerrojo %i');
  assert.equal(one(service, 'User'), 'buoh-cerrojo');
  assert.equal(one(service, 'Restart'), 'always');
  assert.equal(one(service, 'RuntimeDirectory'), 'buoh-cerrojo-%i');
  assert.match(read('infra/vps-produccion/preparar.sh'), /^ {2}usuario buoh-cerrojo$/mu);
  assert.match(read('infra/vps-produccion/vigilar.sh'), /\/run\/buoh-cerrojo-\$instancia\/estado/u);
});

test('cuenta.sh corre la orden cuenta como buoh-api, con el entorno de su unidad y en la terminal', () => {
  const script = read('infra/vps-produccion/cuenta.sh');
  assert.match(script, /^readonly UNIDAD=\/etc\/systemd\/system\/buoh-api\.service$/mu);
  assert.match(script, /Environment=\* \| EnvironmentFile=\* \| LoadCredentialEncrypted=\*\)/u);
  assert.match(script, /systemd-run --quiet --pty --wait --collect --uid=buoh-api --gid=buoh-api/u);
  assert.match(script, /node_modules\/\.bin\/node apps\/api\/dist\/cli\/cuenta\.js "\$@"$/mu);
  // La orden de ADR-0019 §3, que compila apps/api a dist/cli/, como serve.js.
  assert.ok(statSync(join(root, 'apps/api/src/cli/cuenta.ts')).isFile());
  const api = one(parseUnit('buoh-api.service').get('Service'), 'ExecStart');
  assert.ok(
    api.startsWith(`${ARRANCAR} ${NODE} `) && api.endsWith(' apps/api/dist/cli/serve.js'),
    api,
  );
  assert.match(read('infra/vps-produccion/preparar.sh'), /"\$aqui\/cuenta\.sh" "\$LIB\/"/u);
});

test('los scripts son ejecutables', () => {
  for (const name of readdirSync(vps).filter((file) => file.endsWith('.sh'))) {
    assert.ok((statSync(join(vps, name)).mode & 0o111) !== 0, name);
  }
});

// Lo que comprobaba scripts/render-datos-blueprint.test.mjs con las fuentes, hasta que lo quitó el
// PR 6 de ADR-0028 §15: ahora, sobre las unidades del VPS y el actualizador. Así, una variable nueva
// en un esquema, otro tamaño de V8 o una dependencia nueva entre paquetes vuelven a hacer fallar CI.

/** Las claves `BUOH_*` del primer `z.object({ … })` que sigue a `marker` en una fuente. */
function schemaKeys(path, marker) {
  const source = read(path);
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `${path} tiene ${marker}`);
  const body = source.slice(start, source.indexOf('\n});', start));
  return [...body.matchAll(/^ {2}(BUOH_[A-Z0-9_]+):/gmu)].map((match) => match[1]);
}

/** Los tamaños de V8 de una constante `<NAME>_NODE_FLAGS`, leídos de `src/node-flags.ts`. */
function nodeFlags(path, name) {
  const match = new RegExp(`${name} = \\[([^\\]]+)\\] as const;`, 'u').exec(read(path));
  assert.ok(match, `${path} define ${name}`);
  return [...match[1].matchAll(/'([^']+)'/gu)].map((item) => item[1]);
}

/** Los nombres de las variables de una constante de `apps/api/src/config.ts`. */
function apiConfigVariables(constant) {
  const match = new RegExp(
    `^const ${constant} = (?:'([A-Z0-9_]+)'|\\{([^}]+)\\} as const);$`,
    'mu',
  ).exec(read('apps/api/src/config.ts'));
  assert.ok(match, `apps/api/src/config.ts define ${constant}`);
  return match[1] === undefined
    ? [...match[2].matchAll(/'([A-Z0-9_]+)'/gu)].map((item) => item[1])
    : [match[1]];
}

/** Los `@buoh/*` de los que depende un `package.json`, con `dependencies` y `devDependencies`. */
function buohDeps(dir) {
  const manifest = JSON.parse(read(`${dir}/package.json`));
  return [
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
  ].flatMap((name) => /^@buoh\/(.+)$/u.exec(name)?.slice(1) ?? []);
}

/** Las carpetas de `kind` (`apps` o `packages`) de las que dependen `dirs`, recursivo, ordenadas. */
function depsOf(dirs, kind) {
  const found = new Set();
  const pending = [...dirs];
  while (pending.length > 0) {
    for (const name of buohDeps(pending.pop())) {
      const dir = `${kind}/${name}`;
      if (!found.has(dir) && existsSync(join(root, dir))) {
        found.add(dir);
        pending.push(dir);
      }
    }
  }
  return [...found].sort();
}

/** Las apps que arma cada servicio del actualizador, en el orden de sus rutas. */
const SERVICE_APPS = {
  ingesta: ['apps/market-data-worker'],
  operaciones: ['apps/market-data-worker', 'apps/api', 'apps/backtest'],
  senales: ['apps/signal-engine', 'apps/backtest', 'apps/market-data-worker'],
  api: ['apps/api', 'apps/web', 'apps/market-data-worker', 'apps/backtest'],
};

test('las unidades arrancan con los tamaños de V8 de node-flags.ts y los símbolos de LOG_SEQUENCES', () => {
  const worker = nodeFlags('apps/market-data-worker/src/node-flags.ts', 'WORKER_NODE_FLAGS');
  const api = nodeFlags('apps/api/src/node-flags.ts', 'API_NODE_FLAGS');
  const start = (unit) => one(parseUnit(unit).get('Service'), 'ExecStart');
  assert.equal(
    start('buoh-ingesta@.service'),
    `${ARRANCAR} ${NODE} ${worker.join(' ')} apps/market-data-worker/dist/cli/ingest.js --live --symbol R_100 --symbol frxXAUUSD`,
  );
  assert.equal(
    start('buoh-operaciones.service'),
    `${ARRANCAR} ${NODE} ${worker.join(' ')} apps/market-data-worker/dist/cli/operations.js`,
  );
  assert.equal(
    start('buoh-api.service'),
    `${ARRANCAR} ${NODE} ${api.join(' ')} apps/api/dist/cli/serve.js`,
  );
  // El motor de señales, con su orden start, desde su carpeta (PR 4 de ADR-0026 §13).
  const signals = JSON.parse(read('apps/signal-engine/package.json')).scripts.start;
  assert.match(
    signals,
    /^node --max-semi-space-size=1 --max-old-space-size=256 dist\/cli\/senales\.js$/u,
  );
  assert.equal(
    start('buoh-senales@.service'),
    `${ARRANCAR} ${NODE} ${signals.slice('node '.length).replace('dist/', 'apps/signal-engine/dist/')}`,
  );
  for (const path of [
    'apps/market-data-worker/src/cli/ingest.ts',
    'apps/market-data-worker/src/cli/operations.ts',
    'apps/market-data-worker/src/cli/migrate-senales.ts',
    'apps/api/src/cli/serve.ts',
    'apps/signal-engine/src/cli/senales.ts',
  ]) {
    assert.ok(existsSync(join(root, path)), path);
  }
  // Cada --symbol, una secuencia en vivo de LOG_SEQUENCES, y los mismos en BUOH_OPERACIONES_SIMBOLOS.
  const args = start('buoh-ingesta@.service').split(' ');
  const captured = args.flatMap((arg, index) => (args[index - 1] === '--symbol' ? [arg] : []));
  const operaciones = unitEnvironment(parseUnit('buoh-operaciones.service').get('Service'));
  assert.deepEqual(operaciones.get('BUOH_OPERACIONES_SIMBOLOS').split(','), captured);
  const source = read('apps/market-data-worker/src/successive-logs.ts');
  const live = [
    ...source.matchAll(
      /export const \w+: LogSequence = Object\.freeze\(\{\n {2}name: '([^']+)',\n(?: {2}[a-zA-Z]+: '[^']*',\n)*? {2}kind: 'live',\n\}\);/gu,
    ),
  ].map((match) => match[1]);
  assert.deepEqual(live, ['R_100', 'frxXAUUSD']);
  assert.deepEqual(captured, live);
});

test('las unidades dan las variables de los esquemas del worker y de la API', () => {
  const env = (unit) => [...unitEnvironment(parseUnit(unit).get('Service')).keys()].sort();
  // En production, el esquema sale del log activo (ADR-0018 §4).
  assert.deepEqual(
    env('buoh-ingesta@.service'),
    [
      ...schemaKeys('apps/market-data-worker/src/config.ts', 'const postgresEnvironmentSchema'),
      ...schemaKeys('apps/market-data-worker/src/config.ts', 'const environmentSchema'),
    ]
      .filter((key) => key !== 'BUOH_POSTGRES_SCHEMA')
      .sort(),
  );
  assert.deepEqual(
    env('buoh-operaciones.service'),
    schemaKeys(
      'apps/market-data-worker/src/operations/config.ts',
      'const operationsEnvironmentSchema',
    ).sort(),
  );
  assert.deepEqual(
    env('buoh-senales@.service'),
    schemaKeys('apps/signal-engine/src/config.ts', 'const environmentSchema').sort(),
  );
  const api = env('buoh-api.service');
  for (const key of [
    ...apiConfigVariables('RESEARCH_STORAGE_VARIABLES'),
    ...apiConfigVariables('RESEARCH_ADDRESSES_VARIABLE'),
  ]) {
    assert.ok(api.includes(key), key);
  }
});

test('el actualizador arma cada servicio con sus apps, los paquetes de los que dependen y la raíz', () => {
  const dump = spawnSync(
    'python3',
    ['-c', 'import json, actualizador as a; print(json.dumps(a.SERVICES))'],
    { cwd: vps, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
  );
  assert.equal(dump.status, 0, dump.stderr);
  const services = JSON.parse(dump.stdout);
  assert.deepEqual(depsOf(['apps/market-data-worker'], 'packages'), [
    'packages/contracts',
    'packages/domain',
  ]);
  for (const [name, apps] of Object.entries(SERVICE_APPS)) {
    // Las apps de las que dependen las suyas, como el worker en la API: si no, no se desplegaría.
    for (const dep of depsOf(apps, 'apps')) {
      assert.ok(apps.includes(dep), `${name}: falta ${dep}`);
    }
    const packages = depsOf(apps, 'packages');
    assert.deepEqual(
      services[name][0],
      [
        ...[...apps, ...packages].map((dir) => `${dir}/`),
        ...(VPS_PATHS[name] ?? []),
        'package.json',
        'pnpm-lock.yaml',
        'pnpm-workspace.yaml',
        '.npmrc',
        '.node-version',
        'tsconfig.base.json',
      ],
      name,
    );
    assert.deepEqual(
      services[name][1],
      [
        ...apps.flatMap((dir) =>
          existsSync(join(root, `${dir}/integration`))
            ? [`${dir}/test/`, `${dir}/integration/`]
            : [`${dir}/test/`],
        ),
        ...packages.map((dir) => `${dir}/test/`),
      ],
      name,
    );
  }
});
