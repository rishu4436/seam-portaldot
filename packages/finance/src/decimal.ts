/**
 * Exact fixed-point arithmetic for token amounts, prices and rates.
 *
 * Settlement values are never represented as JavaScript numbers. Token amounts are integer base
 * units (bigint) with an explicit decimals count; prices and rates use WAD (1e18) fixed point.
 */

export const WAD = 10n ** 18n;
export const BPS = 10_000n;

export type Rounding = "down" | "up" | "half-even";

export class DecimalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecimalError";
  }
}

function assertDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 77) {
    throw new DecimalError(`decimals must be an integer between 0 and 77, got ${decimals}`);
  }
}

export function pow10(decimals: number): bigint {
  assertDecimals(decimals);
  return 10n ** BigInt(decimals);
}

const DECIMAL_RE = /^(-)?(\d+)(?:\.(\d+))?$/;

/**
 * Parse a human decimal string ("12.5") into integer base units. Inputs with more fractional digits
 * than `decimals` are rejected unless an explicit rounding mode is passed: silently truncating a
 * user-entered amount would change what they approved.
 */
export function parseUnits(value: string, decimals: number, rounding?: Rounding): bigint {
  assertDecimals(decimals);
  const m = DECIMAL_RE.exec(value.trim());
  if (!m) throw new DecimalError(`not a decimal number: ${JSON.stringify(value)}`);
  const [, sign, whole, frac = ""] = m;
  const scale = pow10(decimals);
  let units: bigint;
  if (frac.length <= decimals) {
    units = BigInt(whole) * scale + BigInt(frac.padEnd(decimals, "0") || "0");
  } else {
    if (!rounding) {
      throw new DecimalError(
        `${value} has ${frac.length} fractional digits; this asset supports ${decimals}`,
      );
    }
    const excess = pow10(frac.length - decimals);
    const exact = BigInt(whole + frac);
    units = divRound(exact, excess, rounding);
  }
  return sign ? -units : units;
}

/** Format integer base units as a decimal string without trailing zeros. */
export function formatUnits(units: bigint, decimals: number): string {
  const scale = pow10(decimals);
  const neg = units < 0n;
  const abs = neg ? -units : units;
  const whole = abs / scale;
  const frac =
    decimals === 0 ? "" : (abs % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/** Integer division with an explicit rounding mode. */
export function divRound(n: bigint, d: bigint, rounding: Rounding = "down"): bigint {
  if (d === 0n) throw new DecimalError("division by zero");
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const q = n / d;
  const r = n % d;
  if (r === 0n) return q;
  const negative = n < 0n;
  switch (rounding) {
    case "down":
      // toward negative infinity
      return negative ? q - 1n : q;
    case "up":
      return negative ? q : q + 1n;
    case "half-even": {
      const floor = negative ? q - 1n : q;
      const twice = (n - floor * d) * 2n; // remainder measured from the floor, always >= 0
      if (twice > d) return floor + 1n;
      if (twice < d) return floor;
      return floor % 2n === 0n ? floor : floor + 1n;
    }
  }
}

/** (a * b) / d with a single rounding step. */
export function mulDiv(a: bigint, b: bigint, d: bigint, rounding: Rounding = "down"): bigint {
  return divRound(a * b, d, rounding);
}

export function wadMul(a: bigint, b: bigint, rounding: Rounding = "down"): bigint {
  return mulDiv(a, b, WAD, rounding);
}

export function wadDiv(a: bigint, b: bigint, rounding: Rounding = "down"): bigint {
  return mulDiv(a, WAD, b, rounding);
}

/** Parse a decimal string as WAD fixed point ("1.05" -> 1.05e18). */
export function wad(value: string): bigint {
  return parseUnits(value, 18, "half-even");
}

export function formatWad(value: bigint, maxFractionDigits = 18): string {
  if (maxFractionDigits >= 18) return formatUnits(value, 18);
  const step = pow10(18 - maxFractionDigits);
  return formatUnits(divRound(value, step, "half-even") * step, 18);
}

/** Integer square root (floor). */
export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new DecimalError("square root of a negative number");
  if (n < 2n) return n;
  let x = BigInt(Math.floor(Math.sqrt(Number(n))));
  // Newton refinement corrects any float error for large inputs.
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) {
      while (x * x > n) x -= 1n;
      while ((x + 1n) * (x + 1n) <= n) x += 1n;
      return x;
    }
    x = y;
  }
}

/** WAD square root: sqrt(a) where a and the result are WAD scaled. */
export function wadSqrt(a: bigint): bigint {
  return isqrt(a * WAD);
}

/** WAD power with an integer exponent, by squaring. */
export function wadPow(base: bigint, exponent: bigint): bigint {
  if (exponent < 0n) throw new DecimalError("negative exponent");
  let result = WAD;
  let b = base;
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = wadMul(result, b, "half-even");
    b = wadMul(b, b, "half-even");
    e >>= 1n;
  }
  return result;
}

export function minBig(...values: bigint[]): bigint {
  return values.reduce((a, b) => (b < a ? b : a));
}

export function maxBig(...values: bigint[]): bigint {
  return values.reduce((a, b) => (b > a ? b : a));
}

/** Value of `units` of a token at `priceWad` (quote currency per whole token), in WAD. */
export function valueOf(units: bigint, decimals: number, priceWad: bigint): bigint {
  return mulDiv(units, priceWad, pow10(decimals));
}

export function bpsOf(amount: bigint, bps: bigint, rounding: Rounding = "down"): bigint {
  if (bps < 0n) throw new DecimalError("negative basis points");
  return mulDiv(amount, bps, BPS, rounding);
}
