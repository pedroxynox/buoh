import { defineConfig } from 'vitest/config';

// Suite offline: log, reloj y temporizador falsos, sin red ni base (ADR-0026 §12).
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
  },
});
