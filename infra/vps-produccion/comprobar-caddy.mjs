// Comprueba el proxy de Caddy delante de la API (ADR-0028 §6): una petición que trae
// CF-Connecting-IP falsificada llega a la API con la dirección de la conexión. Arranca un servidor
// que hace de API en 127.0.0.1:10000 y Caddy con caddy/buoh-api.caddy, sin certificado, en
// 127.0.0.1:18080. Lo corre CI, en el trabajo infra:vps, con el binario fijado en CADDY:
//
//   CADDY=/ruta/a/caddy node infra/vps-produccion/comprobar-caddy.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const aqui = dirname(fileURLToPath(import.meta.url));
const caddy = process.env.CADDY;
assert.ok(caddy !== undefined && caddy !== '', 'falta CADDY, la ruta del binario de Caddy');

const vistas = [];
const api = createServer((request, response) => {
  vistas.push(request.headers['cf-connecting-ip']);
  response.end('{}');
});
await new Promise((resolve) => api.listen(10_000, '127.0.0.1', resolve));

const carpeta = mkdtempSync(join(tmpdir(), 'buoh-caddy-'));
const configuracion = join(carpeta, 'Caddyfile');
writeFileSync(
  configuracion,
  `{\n\tadmin off\n\tauto_https off\n}\n\nhttp://127.0.0.1:18080 {\n\timport ${join(aqui, 'caddy/buoh-api.caddy')}\n}\n`,
);
const proceso = spawn(caddy, ['run', '--config', configuracion, '--adapter', 'caddyfile'], {
  stdio: ['ignore', 'ignore', 'inherit'],
});

try {
  let respuesta;
  for (let intento = 0; intento < 50 && respuesta === undefined; intento += 1) {
    try {
      respuesta = await fetch('http://127.0.0.1:18080/api/salud', {
        headers: { 'CF-Connecting-IP': '203.0.113.7', 'X-Forwarded-For': '203.0.113.8' },
      });
    } catch {
      await sleep(200);
    }
  }
  assert.ok(respuesta !== undefined, 'Caddy no respondió');
  assert.equal(respuesta.status, 200);
  assert.deepEqual(
    vistas,
    ['127.0.0.1'],
    'la API ve la dirección de la conexión, no la falsificada',
  );

  vistas.length = 0;
  await fetch('http://127.0.0.1:18080/api/salud');
  assert.deepEqual(vistas, ['127.0.0.1'], 'sin la cabecera, Caddy la pone');
  console.log('comprobar-caddy: CF-Connecting-IP es siempre la dirección de la conexión.');
} finally {
  proceso.kill('SIGTERM');
  api.close();
  rmSync(carpeta, { force: true, recursive: true });
}
