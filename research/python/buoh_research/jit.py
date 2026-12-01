"""La compilación con Numba de las fórmulas del motor (ADR-0023 §3).

Sin `fastmath`, sin reducciones en paralelo y sin caché en disco: cada operación de coma flotante
queda por separado y en el orden del código, con las reglas de IEEE 754, para que los indicadores
den los mismos bits que TypeScript (ADR-0022 §8). La función compilada conserva la firma de la
original, para los tipos.
"""

from collections.abc import Callable
from typing import Final, cast

import numba

# Las opciones de cada función compilada. Una prueba comprueba que ninguna activa `fastmath`.
FASTMATH: Final = False
PARALLEL: Final = False


def compiled[F: Callable[..., object]](function: F) -> F:
    """La función compilada con Numba, en modo `nopython`, con las opciones de arriba.

    Con el modelo de errores de NumPy, una división entre 0 da un infinito, como en TypeScript, y
    quien llama lo rechaza como un valor no finito.
    """
    return cast(
        F,
        numba.njit(
            function,
            cache=False,
            error_model="numpy",
            fastmath=FASTMATH,
            nogil=True,
            parallel=PARALLEL,
        ),
    )


def compiled_inline[F: Callable[..., object]](function: F) -> F:
    """Como `compiled`, y Numba la inserta entera en cada función compilada que la llama
    (`inline="always"`): sin el costo de la llamada, para las funciones pequeñas que el bucle de la
    búsqueda llama en cada evento (`buoh_research.compiled_loop`)."""
    return cast(
        F,
        numba.njit(
            function,
            cache=False,
            error_model="numpy",
            fastmath=FASTMATH,
            inline="always",
            nogil=True,
            parallel=PARALLEL,
        ),
    )
