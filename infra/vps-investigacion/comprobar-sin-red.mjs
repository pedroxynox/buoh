// Comprueba que Node, con el aislamiento de buoh-backtest.service, arranca pero no resuelve nombres
// ni abre conexiones (ADR-0024 §9, «Red»; PR 5d1 de ADR-0023 §14). Corre la sonda en una unidad
// transitoria de systemd con las directivas de [Service] de esa unidad, salvo las que nombran sus
// usuarios, sus carpetas y su orden, que solo existen en el VPS. Antes, la misma sonda sin
// aislamiento tiene que resolver y conectar, para no dar por buena una sonda que no funciona. Lo
// corre CI con sudo, en el trabajo infra:vps: `sudo node infra/vps-investigacion/comprobar-sin-red.mjs`.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const unit = join(dirname(fileURLToPath(import.meta.url)), 'systemd', 'buoh-backtest.service');
// Las directivas que dependen del VPS: su usuario, sus carpetas y sus órdenes.
const SKIPPED = new Set([
  'Type',
  'User',
  'Group',
  'SupplementaryGroups',
  'ExecStart',
  'ExecStopPost',
  'ReadWritePaths',
  'ReadOnlyPaths',
  'InaccessiblePaths',
]);

const PROBE = `
import dns from 'node:dns';
import net from 'node:net';
const result = {};
result.dns = await new Promise((done) =>
  dns.lookup('github.com', (error) => done(error ? String(error.code) : 'resolved')),
);
result.tcp = await new Promise((done) => {
  const socket = net.connect({ host: '1.1.1.1', port: 443 });
  socket.setTimeout(5000, () => { socket.destroy(); done('timeout'); });
  socket.on('connect', () => { socket.destroy(); done('connected'); });
  socket.on('error', (error) => done(String(error.code)));
});
process.stdout.write(JSON.stringify(result));
`;

function properties(text) {
  const found = [];
  let section = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    if (line.startsWith('[')) {
      section = line;
      continue;
    }
    const at = line.indexOf('=');
    const key = line.slice(0, at);
    if (section === '[Service]' && !SKIPPED.has(key)) {
      found.push(line);
    }
  }
  return found;
}

/** La sonda con `command`, que termina con el Node que la corre. */
function probe(command) {
  const [file, ...args] = command;
  const output = execFileSync(file, [...args, '--input-type=module', '-e', PROBE], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  return JSON.parse(output);
}

const open = probe([process.execPath]);
assert.deepEqual(
  open,
  { dns: 'resolved', tcp: 'connected' },
  'sin aislamiento, la sonda resuelve y conecta',
);

const isolated = probe([
  'systemd-run',
  '--wait',
  '--pipe',
  '--quiet',
  '--collect',
  '--property=User=nobody',
  ...properties(readFileSync(unit, 'utf8')).map((line) => `--property=${line}`),
  process.execPath,
]);
assert.notEqual(
  isolated.dns,
  'resolved',
  'con el aislamiento de buoh-backtest no resuelve nombres',
);
assert.ok(!['connected', 'timeout'].includes(isolated.tcp), 'ni abre conexiones');
process.stdout.write(`buoh-backtest sin red: ${JSON.stringify(isolated)}\n`);
