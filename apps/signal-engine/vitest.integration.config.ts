import { defineConfig } from 'vitest/config';

// Integración contra PostgreSQL y almacenamiento S3-compatible locales (infra/compose.yaml): la
// lectura de la captura, las tablas de `buoh_senales`, el bloqueo y el reinicio (ADR-0026 §12).
export default defineConfig({
  test: {
    fileParallelism: false,
    hookTimeout: 60_000,
    include: ['integration/**/*.test.ts'],
    testTimeout: 60_000,
  },
});
