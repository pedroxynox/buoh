'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

/**
 * Si un clic en la ventana cayó fuera de su panel: el panel la llena entera, así que un clic con la
 * propia `<dialog>` como destino es del fondo que la rodea (ADR-0032 §3). Tiene que haber empezado
 * fuera también (`downTarget`, el destino al pulsar): un arrastre que empieza dentro, como el de
 * seleccionar un identificador para copiarlo, y suelta fuera no la cierra.
 */
export function isBackdropClick(
  downTarget: EventTarget | null,
  target: EventTarget | null,
  dialog: EventTarget,
): boolean {
  return downTarget === dialog && target === dialog;
}

/**
 * La ventana flotante de la web (ADR-0032 §3; concepto de interfaz §16): una `<dialog>` modal del
 * navegador, con su título y una ✕ con texto para el lector de pantalla. Se cierra con la ✕, con Esc
 * o con un clic fuera, empieza con el foco en la ✕ y al cerrarse lo devuelve al botón que la abrió
 * (`focusOpener`, para Safari, que no enfoca un botón al pulsarlo). La página de detrás no
 * se mueve y el contenido largo se desplaza dentro (`.w-dialog` en `globals.css`); por debajo de
 * 960 px ocupa la pantalla entera, y sin animación si el sistema pide reducir el movimiento. Solo
 * existe abierta: la abre y la cierra `open`, que decide la página, y `onClose` le pide cerrarla.
 */
export function Ventana(props: VentanaProps) {
  return props.open ? <OpenVentana {...props} /> : null;
}

interface VentanaProps {
  readonly open: boolean;
  readonly title: string;
  readonly onClose: () => void;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}

function OpenVentana({ title, onClose, actions, children }: VentanaProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const downTarget = useRef<EventTarget | null>(null);
  const titleId = useId();
  // El botón que la abrió, que recupera el foco cuando la ventana desaparece. Se toma al dibujarla
  // por primera vez, antes de que el foco pase a la ✕: en desarrollo, React repite el efecto.
  const [opener] = useState(() =>
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  useEffect(() => {
    const dialog = ref.current;
    if (dialog !== null && !dialog.open) {
      dialog.showModal();
    }
    // El foco empieza en la ✕, no en el «?» del glosario, que saca de la página con un Enter.
    closeRef.current?.focus();
    return () => {
      opener?.focus();
    };
  }, [opener]);
  return (
    <dialog
      ref={ref}
      className="w-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        // Esc: la cierra la página, para que `open` siga siendo la verdad.
        event.preventDefault();
        onClose();
      }}
      onPointerDown={(event) => {
        downTarget.current = event.target;
      }}
      onClick={(event) => {
        if (isBackdropClick(downTarget.current, event.target, event.currentTarget)) {
          onClose();
        }
        downTarget.current = null;
      }}
    >
      <div className="w-dialog__panel">
        <header className="w-dialog__header">
          <h2 id={titleId} className="w-dialog__title">
            {title}
          </h2>
          {actions}
          <button
            ref={closeRef}
            type="button"
            className="b-button b-button--secondary"
            onClick={onClose}
          >
            <span aria-hidden="true">✕</span>
            <span className="b-visually-hidden">Cerrar la ventana</span>
          </button>
        </header>
        <div className="w-dialog__body">{children}</div>
      </div>
    </dialog>
  );
}

/**
 * Enfoca el botón que abre la ventana antes de abrirla: Safari no enfoca un botón al pulsarlo, y la
 * ventana devuelve el foco al elemento que lo tenía al abrirse.
 */
export function focusOpener(event: { readonly currentTarget: HTMLElement }): void {
  event.currentTarget.focus();
}
