import { fork, type ChildProcess } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';

/**
 * El proceso hijo de la cola de la API (ADR-0019 §12): un script propio con `child_process.fork`,
 * nunca en el proceso que atiende las peticiones ni en un `worker_thread`. Recibe un entorno
 * explícito, sin heredar el de la API; los tamaños de V8 al arrancar; un vigilante del padre que lo
 * termina si su memoria residente pasa de su techo; un plazo; y `oom_score_adj`, para que el núcleo
 * prefiera terminarlo a él y no a la API. Su salida estándar y la de errores se descartan: lo único
 * que vuelve es su mensaje por IPC, que el padre valida antes de usarlo.
 */

const MIB = 1024 * 1024;

export interface ChildLimits {
  /** El techo de su memoria residente (`VmRSS`), en bytes. */
  readonly maxResidentBytes: number;
  /** Cada cuánto la mide el vigilante. */
  readonly sampleIntervalMs: number;
  readonly oomScoreAdj: number;
  /** Los tamaños de V8 al arrancar. */
  readonly nodeFlags: readonly string[];
  readonly timeoutMs: number;
}

/**
 * Los límites del hijo de los estadísticos (ADR-0025 §3 y §10): los de la réplica en su memoria
 * (`REPLICA_CHILD_LIMITS` de `@buoh/backtest/ejecutar`: 180 MiB, cada 100 ms, `oom_score_adj` de
 * 1000 y los mismos tamaños de V8), con un plazo de 1 hora. En la medición del PR 4a de ADR-0025,
 * tres series de 1 000 000 de filas llegaron a unos 130 MiB en unos 95 s (ADR-0019 §12, precisión
 * de ese PR).
 */
export const STATISTICS_CHILD_LIMITS: ChildLimits = {
  maxResidentBytes: 180 * MIB,
  sampleIntervalMs: 100,
  oomScoreAdj: 1000,
  nodeFlags: ['--max-semi-space-size=1', '--max-old-space-size=96'],
  timeoutMs: 60 * 60 * 1000,
};

/**
 * Los límites del hijo de la réplica (ADR-0019 §12; ADR-0024 §9; ADR-0025 §6): los de
 * `REPLICA_CHILD_LIMITS` de `@buoh/backtest/ejecutar`, que fijó la medición del PR 4c de ADR-0024
 * §12, con su plazo de 4 horas. Se copian aquí para que el proceso de la API no cargue ese módulo,
 * con el backtest entero; `test/reviews.test.ts` comprueba que son los mismos.
 */
export const REPLICA_CHILD_LIMITS: ChildLimits = {
  maxResidentBytes: 180 * MIB,
  sampleIntervalMs: 100,
  oomScoreAdj: 1000,
  nodeFlags: ['--max-semi-space-size=1', '--max-old-space-size=96'],
  timeoutMs: 4 * 60 * 60 * 1000,
};

/**
 * Los límites del hijo de la prueba diaria de la deriva (ADR-0025 §9 y §10; PR 7b de ADR-0026 §13):
 * los de los estadísticos en su memoria, con un plazo de 30 minutos. Su trabajo son las filas que
 * mira de la cadena de una versión, sus operaciones y las de su base, y sus 10 000 permutaciones;
 * su memoria y su duración medidas están en ADR-0019 §12 (precisión del PR 7b).
 */
export const DRIFT_CHILD_LIMITS: ChildLimits = {
  maxResidentBytes: 180 * MIB,
  sampleIntervalMs: 100,
  oomScoreAdj: 1000,
  nodeFlags: ['--max-semi-space-size=1', '--max-old-space-size=96'],
  timeoutMs: 30 * 60 * 1000,
};

/**
 * Cómo terminó un hijo: `message`, con lo que envió por IPC y saliendo con 0; `out_of_memory`, el
 * vigilante lo terminó, agotó su heap de V8 (`SIGABRT`) o el núcleo lo mató (`SIGKILL` que no envió
 * el padre); `timeout`, el plazo venció; `interrupted`, el padre lo paró, o recibió `SIGTERM`,
 * `SIGINT` o `SIGHUP`, como en un despliegue o un reinicio; y `crashed`, cualquier otro final, como
 * una salida sin mensaje o un mensaje que no se pudo enviar.
 */
export type ChildOutcome =
  | { readonly kind: 'message'; readonly message: unknown }
  | { readonly kind: 'out_of_memory' }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'interrupted' }
  | { readonly kind: 'crashed' };

export interface RunningChild {
  readonly result: Promise<ChildOutcome>;
  /** Lo termina, si sigue, con `SIGKILL`: su final es `interrupted`. */
  stop(): void;
}

/** Lo que usa el hijo del sistema: se sustituye en las pruebas. */
export interface ChildSystem {
  readonly fork: typeof fork;
  /** La memoria residente del proceso en bytes, de `/proc/<pid>/status`, o `null` si no se lee. */
  readonly residentBytes: (pid: number) => Promise<number | null>;
  /** Escribe su `oom_score_adj`; rechaza si no puede. */
  readonly setOomScoreAdj: (pid: number, value: number) => Promise<void>;
  readonly setInterval: (run: () => void, ms: number) => () => void;
  readonly setTimeout: (run: () => void, ms: number) => () => void;
}

const VM_RSS = /^VmRSS:\s+(\d+)\s+kB$/mu;

export const LINUX_CHILD_SYSTEM: ChildSystem = {
  fork,
  residentBytes: async (pid) => {
    try {
      const match = VM_RSS.exec(await readFile(`/proc/${String(pid)}/status`, 'utf8'));
      return match?.[1] === undefined ? null : Number(match[1]) * 1024;
    } catch {
      return null;
    }
  },
  setOomScoreAdj: (pid, value) => writeFile(`/proc/${String(pid)}/oom_score_adj`, String(value)),
  setInterval: (run, ms) => {
    const timer = setInterval(run, ms);
    return () => {
      clearInterval(timer);
    };
  },
  setTimeout: (run, ms) => {
    const timer = setTimeout(run, ms);
    return () => {
      clearTimeout(timer);
    };
  },
};

export interface StartChildInput {
  /** La ruta del script compilado. */
  readonly script: string;
  /** Su entorno entero: no hereda ninguna otra variable. */
  readonly env: Readonly<Record<string, string>>;
  readonly limits: ChildLimits;
  /** El trabajo, que recibe por IPC al arrancar. */
  readonly message: unknown;
  readonly system?: ChildSystem;
  /** Si no pudo escribir su `oom_score_adj`; el hijo sigue. */
  readonly onOomScoreAdjFailed?: () => void;
}

const INTERRUPTING_SIGNALS: ReadonlySet<string> = new Set(['SIGTERM', 'SIGINT', 'SIGHUP']);

/** Arranca un hijo con sus límites y le da su trabajo. */
export function startChild(input: StartChildInput): RunningChild {
  const system = input.system ?? LINUX_CHILD_SYSTEM;
  let child: ChildProcess;
  let ended: ChildOutcome['kind'] | null = null;
  let killedBy: Exclude<ChildOutcome['kind'], 'message'> | null = null;
  let message: { readonly value: unknown } | null = null;
  let stopWatch = (): void => undefined;
  let stopTimer = (): void => undefined;
  let resolveResult: (outcome: ChildOutcome) => void = () => undefined;
  const result = new Promise<ChildOutcome>((resolve) => {
    resolveResult = resolve;
  });
  const finish = (outcome: ChildOutcome): void => {
    if (ended !== null) {
      return;
    }
    ended = outcome.kind;
    stopWatch();
    stopTimer();
    resolveResult(outcome);
  };
  const kill = (reason: Exclude<ChildOutcome['kind'], 'message'>): void => {
    if (ended !== null || killedBy !== null) {
      return;
    }
    killedBy = reason;
    child.kill('SIGKILL');
  };

  try {
    child = system.fork(input.script, [], {
      env: { ...input.env },
      execArgv: [...input.limits.nodeFlags],
      serialization: 'json',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
  } catch {
    return { result: Promise.resolve({ kind: 'crashed' }), stop: () => undefined };
  }
  child.on('message', (value: unknown) => {
    message ??= { value };
  });
  child.on('error', () => {
    // Un hijo que no arranca termina aquí; uno en marcha cuyo mensaje no se pudo enviar, al salir.
    if (child.pid === undefined) {
      finish({ kind: 'crashed' });
    } else {
      kill('crashed');
    }
  });
  child.on('exit', (code, signal) => {
    if (killedBy !== null) {
      finish({ kind: killedBy });
    } else if (signal === 'SIGABRT' || signal === 'SIGKILL' || code === 134) {
      finish({ kind: 'out_of_memory' });
    } else if (signal !== null && INTERRUPTING_SIGNALS.has(signal)) {
      finish({ kind: 'interrupted' });
    } else if (code === 0 && message !== null) {
      finish({ kind: 'message', message: message.value });
    } else {
      finish({ kind: 'crashed' });
    }
  });

  const pid = child.pid;
  if (pid !== undefined) {
    system.setOomScoreAdj(pid, input.limits.oomScoreAdj).catch(() => {
      input.onOomScoreAdjFailed?.();
    });
    let sampling = false;
    stopWatch = system.setInterval(() => {
      if (sampling) {
        return;
      }
      sampling = true;
      void system.residentBytes(pid).then((bytes) => {
        sampling = false;
        if (bytes !== null && bytes > input.limits.maxResidentBytes) {
          kill('out_of_memory');
        }
      });
    }, input.limits.sampleIntervalMs);
    stopTimer = system.setTimeout(() => {
      kill('timeout');
    }, input.limits.timeoutMs);
    child.send(input.message as object, (error) => {
      if (error !== null) {
        kill('crashed');
      }
    });
  }

  return {
    result,
    stop: () => {
      kill('interrupted');
    },
  };
}
