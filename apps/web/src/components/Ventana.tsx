'use client';

import { useEffect, useId, useRef, type ReactNode } from 'react';

/**
 * Si un clic en la ventana cayó fuera de su panel: el panel la llena entera, así que un clic con la
 * propia `<dialog>` como destino es del fondo que la rodea (ADR-0032 §3).
 */
export function isBackdropClick(target: EventTarget | null, dialog: EventTarget): boolean {
  return target === dialog;
}

/**
 * La ventana flotante de la web (ADR-0032 §3; concepto de interfaz §16): una `<dialog>` modal del
 * navegador, con su título y una ✕ con texto para el lector de pantalla. Se cierra con la ✕, con Esc
 * o con un clic fuera, y al cerrarse devuelve el foco al botón que la abrió. La página de detrás no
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
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    // El botón que la abrió, que recupera el foco cuando la ventana desaparece.
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (dialog !== null && !dialog.open) {
      dialog.showModal();
    }
    return () => {
      opener?.focus();
    };
  }, []);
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
      onClick={(event) => {
        if (isBackdropClick(event.target, event.currentTarget)) {
          onClose();
        }
      }}
    >
      <div className="w-dialog__panel">
        <header className="w-dialog__header">
          <h2 id={titleId} className="w-dialog__title">
            {title}
          </h2>
          {actions}
          <button type="button" className="b-button b-button--secondary" onClick={onClose}>
            <span aria-hidden="true">✕</span>
            <span className="b-visually-hidden">Cerrar la ventana</span>
          </button>
        </header>
        <div className="w-dialog__body">{children}</div>
      </div>
    </dialog>
  );
}
