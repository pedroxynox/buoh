// Comprueba que Node, con el aislamiento de buoh-backtest.service, arranca pero no resuelve nombres
// ni abre conexiones (ADR-0024 §9, «Red»; PR 5d1 de ADR-0023 §14). Corre la sonda en una unidad
// de systemd con las directivas de [Service] de esa unidad, salvo las que nombran sus usuarios, sus
// carpetas y su orden, que solo existen en el VPS. Es un archivo de unidad, en /run, y no una
// unidad transitoria, para que systemd lea las directivas como en el VPS: `systemd-run` no admite,
// por ejemplo, `RestrictAddressFamilies=none`. Antes, la misma sonda sin aislamiento tiene que
// resolver y conectar, para no dar por buena una sonda que no funciona. Lo corre CI con sudo, en
// el trabajo infra:vps: `sudo node infra/vps-investigacion/comprobar-sin-red.mjs`.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = join(dirname(fileURLToPath(import.meta.url)), 'systemd', 'buoh-backtest.service');
const UNIT = 'buoh-backtest-sonda.service';
const UNIT_PATH = `/run/systemd/system/${UNIT}`;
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

/** Las directivas de [Service] de `text` que no dependen del VPS, como líneas de la unidad. */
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
    const key = line.slice(0, line.indexOf('='));
    if (section === '[Service]' && !SKIPPED.has(key)) {
      found.push(line);
    }
  }
  return found;
}

const directory = mkdtempSync('/run/buoh-sonda-');
try {
  chmodSync(directory, 0o755);
  const probe = join(directory, 'sonda.mjs');
  const output = join(directory, 'salida.json');
  writeFileSync(probe, PROBE, { mode: 0o644 });

  const open = JSON.parse(execFileSync(process.execPath, [probe], { encoding: 'utf8' }));
  assert.deepEqual(
    open,
    { dns: 'resolved', tcp: 'connected' },
    'sin aislamiento, la sonda resuelve y conecta',
  );

  writeFileSync(
    UNIT_PATH,
    [
      '[Service]',
      'Type=oneshot',
      'User=nobody',
      `ExecStart=${process.execPath} ${probe}`,
      `StandardOutput=file:${output}`,
      ...properties(readFileSync(source, 'utf8')),
      '',
    ].join('\n'),
  );
  execFileSync('systemctl', ['daemon-reload']);
  try {
    execFileSync('systemctl', ['start', UNIT]);
  } catch (error) {
    // El registro de la sonda, para saber qué directiva no dejó arrancar a Node.
    execFileSync('journalctl', ['--no-pager', '-u', UNIT], { stdio: 'inherit' });
    throw error;
  }
  const isolated = JSON.parse(readFileSync(output, 'utf8'));
  assert.notEqual(
    isolated.dns,
    'resolved',
    'con el aislamiento de buoh-backtest no resuelve nombres',
  );
  // Sin ninguna familia de sockets, abrir uno falla antes de tocar la red: así la sonda no da por
  // buena una unidad que solo tuviera PrivateNetwork=.
  assert.equal(isolated.tcp, 'EAFNOSUPPORT', 'ni abre conexiones, sin familias de sockets');
  process.stdout.write(`buoh-backtest sin red: ${JSON.stringify(isolated)}\n`);
} finally {
  rmSync(UNIT_PATH, { force: true });
  rmSync(directory, { recursive: true, force: true });
  try {
    execFileSync('systemctl', ['daemon-reload']);
  } catch {
    // Sin systemd no hay nada que recargar.
  }
}
