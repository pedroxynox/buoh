// Las vigilancias «operaciones» y «salud» del VPS de producción (ADR-0028 §10). La arranca
// buoh-vigilar-operaciones@exito o @fallo al terminar cada ejecución de buoh-operaciones (OnSuccess
// y OnFailure), con el resultado en MONITOR_SERVICE_RESULT y la ejecución en MONITOR_INVOCATION_ID.
//
// - «operaciones» recibe un fallo si la ejecución no terminó bien.
// - «salud» recibe un fallo si un símbolo de BUOH_OPERACIONES_SIMBOLOS no tiene su informe de salud
//   en la ejecución, o si no da healthy con el mercado abierto. El mercado está cerrado si el último
//   aviso market_closed de la captura de ese símbolo, de los últimos 7 días, espera todavía: hasta su
//   opens_at_utc o el final de su wait_ms, lo que llegue después, y 10 minutos más para volver a
//   conectar (runbook de ingesta, «Mercado cerrado»). La captura deja un solo aviso por espera, y la
//   del fin de semana del oro dura unas 49 horas.
// - «salud» también recibe un fallo si la captura de un símbolo rechazó el catálogo de Deriv en las
//   últimas 2 horas (el aviso catalog_rejected, con su motivo), aunque dé healthy: sigue con el último
//   catálogo válido de su log, y el log siguiente, sin ninguno, no podría suscribirse (precisión del
//   2026-12-28 de ADR-0012 §7). La captura pide el catálogo en cada conexión, más o menos cada hora.
//
// Las direcciones de Healthchecks.io son secretas: se leen de las credenciales de la unidad y nunca
// se escriben en el diario. Lo que manda es el motivo, sin datos de mercado.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const HEALTHCHECKS = /^https:\/\/hc-ping\.com\/[0-9a-f-]{36}$/u;
const INVOCATION = /^[0-9a-f]{32}$/u;
/** Lo que se mira hacia atrás en el diario de la captura: más que el cierre más largo del oro. */
export const VENTANA_INGESTA_MS = 7 * 24 * 60 * 60 * 1000;
/** Lo que tiene la captura, tras la reapertura, para volver a conectar y dar healthy. */
export const MARGEN_REAPERTURA_MS = 10 * 60 * 1000;
/** Lo que un catálogo rechazado deja a «salud» en fallo: más que lo que suele durar una conexión. */
export const VENTANA_CATALOGO_MS = 2 * 60 * 60 * 1000;
/** Los avisos de la captura que «salud» lee de su diario (`journalctl --grep`, PCRE2). */
export const AVISOS_DE_LA_CAPTURA = 'market_closed|catalog_rejected';

/** Los objetos JSON de las líneas de un diario en `journalctl -o json`, con su hora en ms. */
export function lineasDelDiario(texto) {
  const lineas = [];
  for (const crudo of texto.split('\n')) {
    if (crudo.trim() === '') {
      continue;
    }
    let entrada;
    try {
      entrada = JSON.parse(crudo);
    } catch {
      continue;
    }
    if (typeof entrada.MESSAGE !== 'string' || typeof entrada.__REALTIME_TIMESTAMP !== 'string') {
      continue;
    }
    let mensaje;
    try {
      mensaje = JSON.parse(entrada.MESSAGE);
    } catch {
      continue;
    }
    if (typeof mensaje === 'object' && mensaje !== null && !Array.isArray(mensaje)) {
      lineas.push({ ms: Math.floor(Number(entrada.__REALTIME_TIMESTAMP) / 1000), mensaje });
    }
  }
  return lineas;
}

/** Si el último aviso `market_closed` del símbolo dice que su mercado sigue cerrado en `ahora`. */
export function mercadoCerrado(avisos, simbolo, ahora) {
  const ultimo = avisos
    .filter(
      ({ ms, mensaje }) =>
        mensaje.event === 'market_closed' &&
        mensaje.symbol === simbolo &&
        ms <= ahora &&
        ahora - ms <= VENTANA_INGESTA_MS,
    )
    .sort((a, b) => a.ms - b.ms)
    .at(-1);
  if (ultimo === undefined) {
    return false;
  }
  const abre =
    typeof ultimo.mensaje.opens_at_utc === 'string' ? Date.parse(ultimo.mensaje.opens_at_utc) : NaN;
  const espera = ultimo.ms + Number(ultimo.mensaje.wait_ms);
  const hasta = Math.max(
    Number.isFinite(abre) ? abre : -Infinity,
    Number.isFinite(espera) ? espera : -Infinity,
  );
  return hasta + MARGEN_REAPERTURA_MS > ahora;
}

/**
 * El motivo del último aviso `catalog_rejected` de la captura del símbolo en las últimas 2 horas
 * (`VENTANA_CATALOGO_MS`), o `null` si no hay ninguno.
 */
export function catalogoRechazado(avisos, simbolo, ahora) {
  const ultimo = avisos
    .filter(
      ({ ms, mensaje }) =>
        mensaje.event === 'catalog_rejected' &&
        mensaje.symbol === simbolo &&
        ms <= ahora &&
        ahora - ms <= VENTANA_CATALOGO_MS,
    )
    .sort((a, b) => a.ms - b.ms)
    .at(-1);
  if (ultimo === undefined) {
    return null;
  }
  return typeof ultimo.mensaje.reason === 'string' ? ultimo.mensaje.reason : 'sin motivo';
}

/** Lo que falla de la salud del símbolo en la ejecución, o `null` si da healthy o su mercado está cerrado. */
function motivoDeLaSalud(pasos, avisos, simbolo, ahora) {
  const linea = pasos.find(
    ({ mensaje }) =>
      mensaje.event === 'operations_step' &&
      mensaje.step === 'health' &&
      mensaje.report?.sequence === simbolo,
  );
  if (linea === undefined) {
    return `${simbolo}: sin informe de salud`;
  }
  if (linea.mensaje.status !== 'completed') {
    return `${simbolo}: el paso de la salud falló`;
  }
  const salud = linea.mensaje.report?.report?.service_health;
  if (salud === 'healthy' || mercadoCerrado(avisos, simbolo, ahora)) {
    return null;
  }
  return `${simbolo}: ${typeof salud === 'string' ? salud : 'sin estado'}`;
}

/**
 * La salud de una ejecución: `{ bien, motivos }`. `pasos` son las líneas de la ejecución; `avisos`,
 * las de la captura. De cada símbolo, primero su salud y después su catálogo.
 */
export function decidirSalud({ pasos, avisos, simbolos, ahora }) {
  const motivos = [];
  for (const simbolo of simbolos) {
    const salud = motivoDeLaSalud(pasos, avisos, simbolo, ahora);
    if (salud !== null) {
      motivos.push(salud);
    }
    const catalogo = catalogoRechazado(avisos, simbolo, ahora);
    if (catalogo !== null) {
      motivos.push(`${simbolo}: catálogo de Deriv rechazado (${catalogo})`);
    }
  }
  return { bien: motivos.length === 0, motivos };
}

/** Los símbolos de `BUOH_OPERACIONES_SIMBOLOS`, como los lee buoh-operaciones. */
export function simbolosDe(valor) {
  return (valor ?? '')
    .split(',')
    .map((simbolo) => simbolo.trim())
    .filter((simbolo) => simbolo !== '');
}

function direccion(nombre) {
  const valor = readFileSync(join(process.env.CREDENTIALS_DIRECTORY ?? '', nombre), 'utf8');
  if (!HEALTHCHECKS.test(valor)) {
    throw new Error(`la dirección de ${nombre} no tiene su forma.`);
  }
  return valor;
}

async function senal(nombre, fallo, motivo) {
  const url = `${direccion(nombre)}${fallo ? '/fail' : ''}`;
  let ultimo;
  for (let intento = 0; intento < 3; intento += 1) {
    try {
      const respuesta = await fetch(url, {
        body: motivo,
        method: 'POST',
        signal: AbortSignal.timeout(10_000),
      });
      if (respuesta.ok) {
        return;
      }
      ultimo = `HTTP ${String(respuesta.status)}`;
    } catch (error) {
      ultimo = error instanceof Error ? error.name : 'Error';
    }
  }
  throw new Error(`la señal de ${nombre} no salió (${ultimo ?? '?'}).`);
}

/**
 * Las líneas de `journalctl -o json` con `argumentos`. Con `--grep`, journalctl sale con 1, sin nada
 * en la salida de errores, cuando ninguna entrada coincide: es un diario vacío, no un fallo (así
 * «salud» no recibió ninguna señal desde el 2026-12-14). Cualquier otra salida distinta de 0, o
 * con mensaje, como «No journal files were opened due to insufficient permissions», es un fallo.
 * `ejecutar` es `spawnSync` o, en las pruebas, su sustituto.
 */
export function diario(argumentos, ejecutar = spawnSync) {
  const resultado = ejecutar('journalctl', ['--no-pager', '-o', 'json', ...argumentos], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (resultado.error !== undefined) {
    // ENOENT si no corrió; ENOBUFS si su salida pasó de maxBuffer.
    throw new Error(`journalctl falló (${resultado.error.code ?? resultado.error.name}).`);
  }
  const errores = (resultado.stderr ?? '').trim();
  if (resultado.status === 0) {
    return resultado.stdout;
  }
  if (
    resultado.status === 1 &&
    errores === '' &&
    argumentos.some((argumento) => argumento.startsWith('--grep='))
  ) {
    return resultado.stdout;
  }
  const salida =
    resultado.status === null ? `la señal ${String(resultado.signal)}` : String(resultado.status);
  throw new Error(
    `journalctl salió con ${salida}${errores === '' ? '.' : `: ${errores.split('\n')[0]}`}`,
  );
}

/**
 * Los argumentos de `journalctl` que leen los avisos de la captura (`AVISOS_DE_LA_CAPTURA`) de los
 * últimos 7 días (`VENTANA_INGESTA_MS`).
 */
export function argumentosDeLosAvisos(ahora) {
  return [
    '-u',
    'buoh-ingesta@*.service',
    `--grep=${AVISOS_DE_LA_CAPTURA}`,
    `--since=@${String(Math.floor((ahora - VENTANA_INGESTA_MS) / 1000))}`,
  ];
}

async function principal() {
  const resultado = process.env.MONITOR_SERVICE_RESULT;
  const ejecucion = process.env.MONITOR_INVOCATION_ID ?? '';
  const ahora = Date.now();
  if (resultado === undefined || !INVOCATION.test(ejecucion)) {
    // Sin el monitor, systemd juntó varias ejecuciones: no se sabe cuál terminó (systemd.exec).
    await senal('hc-operaciones', true, 'operaciones: sin el resultado de la ejecución');
    await senal('hc-salud', true, 'salud: sin el resultado de la ejecución');
    return;
  }
  await senal(
    'hc-operaciones',
    resultado !== 'success',
    `operaciones: ${resultado} (${process.env.MONITOR_EXIT_STATUS ?? '?'})`,
  );
  const pasos = lineasDelDiario(diario([`_SYSTEMD_INVOCATION_ID=${ejecucion}`]));
  const avisos = lineasDelDiario(diario(argumentosDeLosAvisos(ahora)));
  const salud = decidirSalud({
    ahora,
    avisos,
    pasos,
    simbolos: simbolosDe(process.env.BUOH_OPERACIONES_SIMBOLOS),
  });
  await senal(
    'hc-salud',
    !salud.bien,
    salud.bien
      ? 'salud: healthy o mercado cerrado, y el catálogo aceptado'
      : `salud: ${salud.motivos.join('; ')}`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  principal().catch((error) => {
    process.stderr.write(
      `vigilar-operaciones: ${error instanceof Error ? error.message : 'error'}\n`,
    );
    process.exitCode = 1;
  });
}
