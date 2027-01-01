import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('decisions:replay usa el script que separa stdout de la compilación', () => {
  const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(scripts['decisions:replay'], 'node scripts/decisions-replay.mjs');
});

test('stdout lleva solo una línea JSON aunque antes se compile el motor (ADR-0026 §9)', () => {
  // Un período inválido termina antes de abrir PostgreSQL o el almacenamiento: no hace falta
  // ningún servicio ni red.
  const result = spawnSync(
    process.execPath,
    [join(root, 'scripts', 'decisions-replay.mjs'), '--from', 'ayer', '--json'],
    { cwd: root, encoding: 'utf8' },
  );

  assert.equal(result.status, 2, result.stderr);
  const lines = result.stdout.split('\n').filter((line) => line.length > 0);
  assert.equal(lines.length, 1, `stdout: ${result.stdout}`);
  const report = JSON.parse(lines[0] ?? '');
  assert.equal(report.code, 'ReplayUsageError');
  assert.equal(report.status, 'failed');
});
