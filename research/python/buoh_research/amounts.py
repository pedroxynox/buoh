"""Los importes de ADR-0022 §5, con la precisión del PR 3b en §13, en punto fijo entero.

Un importe es un entero de Python con 18 decimales (el valor por 10^18), sin tope de tamaño. Las
sumas, las restas y los productos son exactos; los cocientes se redondean a 18 decimales, y el
resultado de una posición, al centavo, los dos al par (el empate va a la cifra par). Es el mismo
cálculo que `packages/strategy-sdk/src/amounts.ts`, y en el motor es el que decide: el rápido, en
binario64, está en `buoh_research.position_kernels`, y se repite con este cuando queda cerca de un
umbral o de un medio centavo (ADR-0023 §3).
"""

import functools
import re
from typing import Final

FIXED_DECIMALS: Final = 18

_SCALE: Final = 10**FIXED_DECIMALS
_CENTS_DIVISOR: Final = 10 ** (FIXED_DECIMALS - 2)

# El mayor entero que binario64 representa sin hueco, como `Number.MAX_SAFE_INTEGER`.
MAX_SAFE_INTEGER: Final = 2**53 - 1

# El decimal canónico de `packages/contracts` (`decimalStringSchema`), solo con dígitos ASCII.
_DECIMAL: Final = re.compile(r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?", re.ASCII)


#: Los textos leídos más recientes de `parse_fixed` y `decimal_to_binary64`: un precio se lee
#: varias veces por evento al armar un grupo, y la caché acota su memoria.
TEXT_CACHE: Final = 4096


def parse_fixed(value: str) -> int:
    """Un decimal canónico en punto fijo, exacto.

    Rechaza lo que no es un decimal de los contratos y lo que tiene más de 18 decimales, que no
    cabría sin redondear.
    """
    # Un `str` exacto pasa por la caché, con el mismo resultado y el mismo error; lo demás, como
    # una subclase de `str`, se lee sin ella.
    if type(value) is str:
        return _parse_text(value)
    return _parse_fixed(value)


@functools.lru_cache(maxsize=TEXT_CACHE)
def _parse_text(value: str) -> int:
    return _parse_fixed(value)


def _parse_fixed(value: str) -> int:
    if not isinstance(value, str) or _DECIMAL.fullmatch(value) is None:
        raise ValueError("El importe no es un decimal canónico.")
    negative = value.startswith("-")
    whole, _, fraction = value.removeprefix("-").partition(".")
    if len(fraction) > FIXED_DECIMALS:
        raise ValueError(f"El importe tiene más de {FIXED_DECIMALS} decimales.")
    units = int(whole + fraction.ljust(FIXED_DECIMALS, "0"))
    return -units if negative else units


def format_fixed(value: int) -> str:
    """Un importe de punto fijo como decimal canónico, sin ceros finales decimales ni `-0`."""
    digits = str(abs(value)).rjust(FIXED_DECIMALS + 1, "0")
    whole = digits[:-FIXED_DECIMALS]
    fraction = digits[-FIXED_DECIMALS:].rstrip("0")
    text = f"{whole}.{fraction}" if fraction else whole
    return f"-{text}" if value < 0 else text


def _divide_half_even(numerator: int, denominator: int) -> int:
    """`numerator / denominator`, redondeado al entero más cercano, con los empates al par."""
    if denominator == 0:
        raise ValueError("División por cero.")
    sign = -1 if (numerator < 0) != (denominator < 0) else 1
    n = abs(numerator)
    d = abs(denominator)
    quotient, remainder = divmod(n, d)
    twice = remainder * 2
    if twice > d or (twice == d and quotient % 2 == 1):
        quotient += 1
    return sign * quotient


def fixed_product(left: int, right: int) -> int:
    """El producto exacto de dos importes. Rechaza uno que necesitaría más de 18 decimales."""
    product = left * right
    if product % _SCALE != 0:
        raise ValueError(f"El producto necesita más de {FIXED_DECIMALS} decimales.")
    # El resto es 0, así que la división entera es exacta también con un producto negativo.
    return product // _SCALE


def fixed_quotient(dividend: int, divisor: int) -> int:
    """El cociente de dos importes, redondeado a 18 decimales, con los empates al par."""
    return _divide_half_even(dividend * _SCALE, divisor)


def fixed_to_cents(value: int) -> int:
    """Un importe en centavos enteros, redondeado al par, como se liquida una posición (§5)."""
    cents = _divide_half_even(value, _CENTS_DIVISOR)
    if abs(cents) > MAX_SAFE_INTEGER:
        raise ValueError("El importe no cabe en centavos enteros seguros.")
    return cents


def cents_to_fixed(cents: int) -> int:
    """Unos centavos enteros en punto fijo."""
    if not isinstance(cents, int) or isinstance(cents, bool) or abs(cents) > MAX_SAFE_INTEGER:
        raise ValueError("Los centavos son un entero seguro.")
    return cents * _CENTS_DIVISOR
