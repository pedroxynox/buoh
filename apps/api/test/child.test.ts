import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  DRIFT_CHILD_LIMITS,
  LINUX_CHILD_SYSTEM,
  startChild,
  STATISTICS_CHILD_LIMITS,
  type ChildLimits,
  type ChildSystem,
} from '../src/queue/child.js';
import { useDeterminismGuards } from './support.js';

// El proceso hijo de la cola (ADR-0019 §12) con un hijo de prueba de verdad
// (`fixtures/hijo.mjs`): su entorno explícito, su mensaje por IPC, su `oom_score_adj`, el vigilante
// de su memoria, su plazo y cada forma de terminar. El hijo de los estadísticos se
// prueba contra el S3 local en integration/family.test.ts.
useDeterminismGuards();

const SCRIPT = fileURLToPath(new URL('./fixtures/hijo.mjs', import.meta.url));
const MIB = 1024 * 1024;

const LIMITS: ChildLimits = {
  maxResidentBytes: 150 * MIB,
  sampleIntervalMs: 20,
  oomScoreAdj: 1000,
  nodeFlags: ['--max-semi-space-size=1', '--max-old-space-size=96'],
  timeoutMs: 20_000,
};

const run = (mode: string, limits: Partial<ChildLimits> = {}, system?: ChildSystem) =>
  startChild({
    script: SCRIPT,
    env: { BUOH_HIJO_MODO: mode },
    limits: { ...LIMITS, ...limits },
    message: { trabajo: 1 },
    ...(system === undefined ? {} : { system }),
  });

describe('startChild', () => {
  it('le da su trabajo por IPC con solo su entorno, y devuelve su mensaje al salir con 0', async () => {
    const outcome = await run('responde').result;
    expect(outcome.kind).toBe('message');
    const message = (outcome as { message: { job: unknown; env: string[] } }).message;
    expect(message.job).toEqual({ trabajo: 1 });
    // Ni una variable de la API: solo la suya y las que pone Node al hacer fork.
    expect(
      message.env.filter(
        (name) => name !== 'NODE_CHANNEL_FD' && name !== 'NODE_CHANNEL_SERIALIZATION_MODE',
      ),
    ).toEqual(['BUOH_HIJO_MODO']);
  });

  it('escribe su oom_score_adj', async () => {
    const outcome = await run('oom_score_adj').result;
    expect(outcome).toEqual({ kind: 'message', message: { value: '1000' } });
  });

  it('el vigilante lo termina si su memoria residente pasa del techo: out_of_memory', async () => {
    // 200 MiB: pasa de un techo de 150 MiB y no de uno de 400 MiB, que solo corta el plazo.
    expect(await run('memoria', { timeoutMs: 5000 }).result).toEqual({ kind: 'out_of_memory' });
    expect(await run('memoria', { maxResidentBytes: 400 * MIB, timeoutMs: 1500 }).result).toEqual({
      kind: 'timeout',
    });
  });

  it('salir con SIGABRT o con 134, como Node al agotar su heap de V8, es out_of_memory', async () => {
    // Un hijo falso: en el sandbox, agotar el heap de verdad tarda unos 10 s, porque el sistema
    // escribe un volcado de memoria. A mano, un hijo de `fork` que lo agota sale con SIGABRT.
    const fake = (code: number | null, signal: NodeJS.Signals | null): ChildSystem => ({
      ...LINUX_CHILD_SYSTEM,
      residentBytes: () => Promise.resolve(null),
      setOomScoreAdj: () => Promise.resolve(),
      fork: (() => {
        const child = Object.assign(new EventEmitter(), {
          pid: 4242,
          exitCode: null,
          signalCode: null,
          kill: () => true,
          send: (_message: unknown, done: (error: Error | null) => void) => {
            done(null);
            setTimeout(() => child.emit('exit', code, signal), 10);
            return true;
          },
        });
        return child;
      }) as unknown as ChildSystem['fork'],
    });
    expect(await run('heap', {}, fake(null, 'SIGABRT')).result).toEqual({ kind: 'out_of_memory' });
    expect(await run('heap', {}, fake(134, null)).result).toEqual({ kind: 'out_of_memory' });
  });

  it('el plazo vencido es timeout, y pararlo es interrupted', async () => {
    expect(await run('espera', { timeoutMs: 300 }).result).toEqual({ kind: 'timeout' });
    const child = run('espera');
    setTimeout(() => {
      child.stop();
    }, 200);
    expect(await child.result).toEqual({ kind: 'interrupted' });
  });

  it('un SIGTERM, como en un despliegue, es interrupted; salir sin mensaje o con otro código, crashed', async () => {
    expect(await run('sigterm').result).toEqual({ kind: 'interrupted' });
    expect(await run('sin_mensaje').result).toEqual({ kind: 'crashed' });
    expect(await run('falla').result).toEqual({ kind: 'crashed' });
  });

  it('un SIGKILL que no envió el padre, como el del núcleo sin memoria, es out_of_memory', async () => {
    let pid: number | undefined;
    const system: ChildSystem = {
      ...LINUX_CHILD_SYSTEM,
      setOomScoreAdj: (childPid, value) => {
        pid = childPid;
        return LINUX_CHILD_SYSTEM.setOomScoreAdj(childPid, value);
      },
    };
    const child = run('espera', {}, system);
    setTimeout(() => {
      if (pid !== undefined) {
        process.kill(pid, 'SIGKILL');
      }
    }, 200);
    expect(await child.result).toEqual({ kind: 'out_of_memory' });
  });

  it('si no puede escribir su oom_score_adj, lo dice y el hijo sigue', async () => {
    let failed = 0;
    const outcome = await startChild({
      script: SCRIPT,
      env: { BUOH_HIJO_MODO: 'responde' },
      limits: LIMITS,
      message: {},
      system: { ...LINUX_CHILD_SYSTEM, setOomScoreAdj: () => Promise.reject(new Error('EACCES')) },
      onOomScoreAdjFailed: () => {
        failed += 1;
      },
    }).result;
    expect(outcome.kind).toBe('message');
    expect(failed).toBe(1);
  });

  it('un hijo que no arranca es crashed', async () => {
    const outcome = await startChild({
      script: '/no/existe/hijo.mjs',
      env: {},
      limits: LIMITS,
      message: {},
    }).result;
    expect(outcome).toEqual({ kind: 'crashed' });
  });

  it('los límites del hijo de los estadísticos: los de la réplica, con 1 hora de plazo', () => {
    expect(STATISTICS_CHILD_LIMITS).toEqual({
      maxResidentBytes: 180 * MIB,
      sampleIntervalMs: 100,
      oomScoreAdj: 1000,
      nodeFlags: ['--max-semi-space-size=1', '--max-old-space-size=96'],
      timeoutMs: 3_600_000,
    });
  });

  it('los límites del hijo de la deriva: los de los estadísticos, con 30 minutos de plazo', () => {
    expect(DRIFT_CHILD_LIMITS).toEqual({
      maxResidentBytes: 180 * MIB,
      sampleIntervalMs: 100,
      oomScoreAdj: 1000,
      nodeFlags: ['--max-semi-space-size=1', '--max-old-space-size=96'],
      timeoutMs: 1_800_000,
    });
  });
});
