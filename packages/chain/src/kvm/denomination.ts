/**
 * Exact native <-> KVM (EVM-facing) amount conversion for Portaldot V3.
 *
 * Verified live on the V3 testnet (2026-12-07, spec 3002): system_properties.tokenDecimals = 14 and
 * Revive.NativeToEthRatio = 10_000, so EVM-facing balances use 18 decimals and 1 native base unit (planck) equals
 * 10^4 EVM base units (wei). Never hard-code that: build a `Denomination` from live values with `denominationFrom`.
 *
 * All math is bigint. A wei amount that is not a whole number of planck is NONREPRESENTABLE and is rejected before
 * anything is signed (the KVM guide says the runtime "may round or reject" such values; SEAM never relies on either).
 */

export interface Denomination {
  /** Native (Substrate) decimals from system_properties.tokenDecimals. */
  nativeDecimals: number;
  /** EVM-facing decimals (18 on every Revive chain). */
  evmDecimals: number;
  /** Revive.NativeToEthRatio: wei per planck. */
  ratio: bigint;
  symbol: string;
}

export class DenominationError extends Error {
  constructor(
    readonly code: "NONREPRESENTABLE" | "NEGATIVE" | "INCONSISTENT" | "BAD_DECIMAL" | "TOO_PRECISE",
    message: string,
  ) {
    super(message);
    this.name = "DenominationError";
  }
}

/** Builds a Denomination from live values and refuses an inconsistent ratio (10^(evm-native) must equal ratio). */
export function denominationFrom(i: {
  tokenDecimals: number;
  nativeToEthRatio: bigint | number | string;
  symbol?: string;
  evmDecimals?: number;
}): Denomination {
  const evmDecimals = i.evmDecimals ?? 18;
  const ratio = BigInt(i.nativeToEthRatio);
  if (!Number.isInteger(i.tokenDecimals) || i.tokenDecimals < 0 || i.tokenDecimals > evmDecimals)
    throw new DenominationError(
      "INCONSISTENT",
      `tokenDecimals ${i.tokenDecimals} is not in 0..${evmDecimals}`,
    );
  if (ratio !== 10n ** BigInt(evmDecimals - i.tokenDecimals))
    throw new DenominationError(
      "INCONSISTENT",
      `NativeToEthRatio ${ratio} != 10^(${evmDecimals}-${i.tokenDecimals}); refusing to guess a conversion`,
    );
  return { nativeDecimals: i.tokenDecimals, evmDecimals, ratio, symbol: i.symbol ?? "tPOT" };
}

/** The values observed on Portaldot V3 testnet spec 3002. Use only as a test fixture; production reads live values. */
export const V3_TESTNET_OBSERVED: Denomination = {
  nativeDecimals: 14,
  evmDecimals: 18,
  ratio: 10_000n,
  symbol: "tPOT",
};

const nonNeg = (v: bigint, what: string) => {
  if (v < 0n) throw new DenominationError("NEGATIVE", `${what} must not be negative`);
};

/** planck -> wei. Always exact. */
export function nativeToEvm(planck: bigint, d: Denomination): bigint {
  nonNeg(planck, "native amount");
  return planck * d.ratio;
}

/** wei -> planck. Throws NONREPRESENTABLE unless wei is a whole number of planck. */
export function evmToNative(wei: bigint, d: Denomination): bigint {
  nonNeg(wei, "EVM amount");
  if (wei % d.ratio !== 0n)
    throw new DenominationError(
      "NONREPRESENTABLE",
      `${wei} wei is not a whole number of native base units (ratio ${d.ratio}); remainder ${wei % d.ratio}`,
    );
  return wei / d.ratio;
}

export const isRepresentableEvmAmount = (wei: bigint, d: Denomination) =>
  wei >= 0n && wei % d.ratio === 0n;

/** Largest representable wei amount <= wei (for UI suggestions only; never used to silently alter a signed amount). */
export const floorToRepresentable = (wei: bigint, d: Denomination) => wei - (wei % d.ratio);

/** Parses a decimal string ("1.5") into base units with `decimals`; rejects excess precision instead of rounding. */
export function parseUnitsExact(text: string, decimals: number): bigint {
  const t = text.trim();
  if (!/^\d+(\.\d+)?$/.test(t))
    throw new DenominationError("BAD_DECIMAL", `not a non-negative decimal: ${text}`);
  const [whole, frac = ""] = t.split(".");
  const trimmed = frac.replace(/0+$/, "");
  if (trimmed.length > decimals)
    throw new DenominationError("TOO_PRECISE", `${text} has more than ${decimals} decimal places`);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(trimmed.padEnd(decimals, "0") || "0");
}

/** Formats base units as an exact decimal string (no floating point). */
export function formatUnitsExact(v: bigint, decimals: number): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const s = 10n ** BigInt(decimals);
  const frac = (a % s).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${a / s}${frac ? `.${frac}` : ""}`;
}

/** A user-entered native amount ("0.5" tPOT) as both representations, exact. */
export function parseNative(text: string, d: Denomination): { planck: bigint; wei: bigint } {
  const planck = parseUnitsExact(text, d.nativeDecimals);
  return { planck, wei: nativeToEvm(planck, d) };
}

/** A wallet/EVM-entered amount ("0.5" with 18 decimals) -> planck; rejects anything finer than one planck. */
export function parseEvm(text: string, d: Denomination): { planck: bigint; wei: bigint } {
  const wei = parseUnitsExact(text, d.evmDecimals);
  return { planck: evmToNative(wei, d), wei };
}
