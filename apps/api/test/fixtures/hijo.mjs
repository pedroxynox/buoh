// Un hijo de prueba para test/child.test.ts: hace lo que dice `BUOH_HIJO_MODO` al recibir su
// trabajo. Sin red, reloj real ni azar.
import { readFileSync } from 'node:fs';

const mode = process.env.BUOH_HIJO_MODO;
const held = [];

process.once('message', (job) => {
  switch (mode) {
    case 'responde':
      process.send({ job, env: Object.keys(process.env).sort() }, () => process.exit(0));
      break;
    case 'oom_score_adj':
      // El padre lo escribe justo después de arrancarlo.
      setTimeout(() => {
        const value = readFileSync('/proc/self/oom_score_adj', 'utf8').trim();
        process.send({ value }, () => process.exit(0));
      }, 300);
      break;
    case 'memoria':
      // 200 MiB fuera del heap de V8, que no corta --max-old-space-size: solo el vigilante.
      held.push(Buffer.alloc(200 * 1024 * 1024, 1));
      setInterval(() => undefined, 1000);
      break;
    case 'espera':
      setInterval(() => undefined, 1000);
      break;
    case 'sigterm':
      process.kill(process.pid, 'SIGTERM');
      break;
    case 'sin_mensaje':
      process.exit(0);
      break;
    case 'falla':
      process.exit(3);
      break;
    default:
      process.exit(4);
  }
});
