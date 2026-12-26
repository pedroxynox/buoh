# @buoh/web — prototipo visual

Prototipo navegable de la interfaz de buoh (`V1-UI-001`), con **datos ficticios**. Implementa el [concepto de interfaz](../../docs/diseno/concepto-de-interfaz.md) con el [sistema de diseño](../../packages/design-system/README.md), bajo las reglas de [ADR-0008](../../docs/arquitectura/adr/0008-linea-visual-marca-y-clientes-web.md).

Desde F2.3 se exporta en dos variantes del mismo código ([ADR-0019](../../docs/arquitectura/adr/0019-api-cuentas-y-auditoria.md) §9), que elige la variable de compilación `NEXT_PUBLIC_BUOH_WEB_TARGET`:

- `out`: el prototipo del escritorio, con datos ficticios, sin formularios y sin llamar a la API (`F2-UI-001`). No tiene cuentas, credenciales, conexión a fuentes ni brókeres, y ninguna pantalla envía órdenes. Es el que empaqueta el escritorio ([ADR-0010](../../docs/arquitectura/adr/0010-prototipo-de-escritorio.md)).
- `out-api`: la que sirve la API (PR 6). Añade las pantallas de inicio de sesión (`/acceso`) y de enlace de alta (`/enlace`), el menú de la sesión y la sección Auditoría con los eventos reales de la cuenta, que llaman a la API del mismo origen. Desde el PR 5 de ADR-0026 §13, también la sección Señales con el motor de señales y sus señales reales (`SenalesReal.tsx`, `senales/`), y en el Laboratorio, las acciones sobre cada versión de `shadow` (`laboratorio/Acciones.tsx`) ([concepto de interfaz](../../docs/diseno/concepto-de-interfaz.md) §19). El QR del enlace lo dibuja `uqr`, dentro de buoh y como SVG en línea. Desde F2.4, el Observatorio y las insignias de modo y salud de la barra superior muestran la salud real de los datos, y la marca «Datos ficticios» va solo en las secciones que siguen con ellos ([concepto de interfaz](../../docs/diseno/concepto-de-interfaz.md) §10). Mercados muestra el gráfico de R_100, en ticks y en velas, con los huecos del log y su motivo, y el catálogo de Deriv, de producción (§11). Desde F2.6, el Laboratorio muestra las versiones de estrategia de la cuenta, con sus reglas en palabras y su ciclo de vida (§15). Desde F2.6b, también el estado del motor de investigación, sus búsquedas y sus informes semanales (§16), y desde F2.7, la repetición de cada finalista con su bloque de contexto (§17). Desde el PR 3 de [ADR-0032](../../docs/arquitectura/adr/0032-pantallas-mas-ligeras.md), el estado del motor está en su propia sección, Motor (`/motor`), y «Qué significa cada término», en `/laboratorio/glosario` (§16).

## Comandos

```text
pnpm --filter @buoh/web run build      # las dos exportaciones: out (escritorio) y out-api (API)
pnpm --filter @buoh/web run test       # cada página de out y de out-api (lee el último build)
pnpm --filter @buoh/web run typecheck
```

`pnpm run test` y `pnpm run verify` construyen antes de probar. `scripts/build-exports.mjs` compila las dos variantes con un identificador de build fijo —así dos exportaciones del mismo commit tienen las mismas rutas— y quita de `out` las rutas de acceso y de enlace. Las tipografías se sirven desde el propio sitio (Fontsource) y no hay recursos de terceros.

## Estructura

| Ruta | Qué contiene |
|---|---|
| `app/` | Una carpeta por sección, las rutas `acceso/` y `enlace/` de `out-api`, el marco (`layout.tsx`) y los estilos `w-*` (`globals.css`) |
| `src/components/` | Marco con barra superior y navegación, gráficos SVG, tarjeta de señal y metadatos de datos; el menú de la sesión (`SessionMenu.tsx`), las pantallas servidas por la API (`auth/`), la salud de los datos de `out-api` (`salud/`, `ObservatorioReal.tsx`), Mercados con datos reales (`mercados/`, `MercadosReal.tsx`) el Laboratorio con el registro de estrategias, las búsquedas del motor de investigación y sus backtests (`laboratorio/`, `LaboratorioReal.tsx`), el Motor (`MotorReal.tsx`), el glosario (`laboratorio/Ayuda.tsx`) y, desde el PR 5 de ADR-0026 §13, Señales (`senales/`, `SenalesReal.tsx`), con las acciones del Laboratorio (`laboratorio/Acciones.tsx`), los eventos del motor de la Auditoría (`auditoria/EventosDelMotor.tsx`) y la hora de cada segundo (`reloj.ts`); las variantes del escritorio de esas secciones, con datos ficticios (`ObservatorioDesktop.tsx`, `MercadosDesktop.tsx`, `LaboratorioDesktop.tsx`, `MotorDesktop.tsx`, `SenalesDesktop.tsx`) |
| `scripts/` | `build-exports.mjs`: compila las dos variantes `out` y `out-api` |
| `test/` | Comprobación de cada página de `out/` y de `out-api/`, de que `out` no llama a la API, de la salud de los datos y el Observatorio de `out-api`, de Mercados con datos reales (`mercados.test.tsx`) y del Laboratorio (`laboratorio.test.tsx`, `laboratorio-motor.test.tsx` y `laboratorio-backtests.test.tsx`), y desde el PR 5 de ADR-0026 §13, de Señales y de las acciones sobre las versiones de `shadow` (`senales.test.tsx`) |

`test/salud.test.ts` compara la causa que lee la web con la derivación real de la salud y con la evaluación real de `data:health`, que carga del dominio y del worker compilados (`packages/domain/dist` y `apps/market-data-worker/dist`) por ruta relativa: `pnpm run verify` los compila antes de probar. Ni `@buoh/domain` ni el worker son dependencias de la web, así que no entran en el JavaScript de ninguna exportación.

Los datos ficticios y sus pruebas de coherencia viven en [`@buoh/prototype-data`](../../packages/prototype-data/README.md), compartidos con el prototipo móvil.

## Configuración de TypeScript

- `tsconfig.json` lo usa Next.js: resuelve `@buoh/*` desde su build (`dist`).
- `tsconfig.typecheck.json` lo usan `tsc` y ESLint: añade alias a `src`, como el resto del monorepo, para no depender del build.
