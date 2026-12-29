import { driftJobSchema, driftTestOf, type DriftOutcome } from '../research/drift.js';

/**
 * `apps/api/dist/cli/deriva.js`: el proceso hijo de la prueba diaria de la deriva de una versión en
 * `shadow` (ADR-0019 §12; ADR-0025 §9 y §10; ADR-0026 §7; PR 7b de su §13). Lo arranca la cola de la
 * API con `child_process.fork`, con un entorno vacío: ni PostgreSQL, ni R2, ni ninguna clave de la
 * API, porque recibe por IPC todo lo que compara, que leyó el padre. Calcula la prueba
 * (`driftTestOf`), la devuelve por IPC y sale con 0. No escribe nada en su salida: el padre la
 * descarta. Si el padre se va, sale.
 */

const reply = (outcome: DriftOutcome): void => {
  process.send?.(outcome, (error: Error | null) => {
    process.exit(error === null ? 0 : 1);
  });
};

process.on('disconnect', () => {
  process.exit(1);
});

process.once('message', (message: unknown) => {
  const job = driftJobSchema.safeParse(message);
  if (!job.success) {
    process.exit(1);
  }
  try {
    reply({ kind: 'tested', statistics: driftTestOf(job.data) });
  } catch {
    process.exit(1);
  }
});
