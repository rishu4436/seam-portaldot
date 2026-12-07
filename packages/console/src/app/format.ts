// Exact amount formatting and native/KVM denomination conversion. No floating point for token amounts.
// Portaldot V3: native balances use NATIVE_DECIMALS (14, read by the portfolio adapter from the runtime), while the
// KVM (pallet-revive) Ethereum RPC reports the same currency with 18 decimals. 1 native base unit = 10^4 EVM wei.
// Amounts that are not a whole number of native base units cannot be represented on the native side and are refused.
export const NATIVE_DECIMALS = 14;
export const EVM_DECIMALS = 18;
export const EVM_PER_NATIVE = 10n ** BigInt(EVM_DECIMALS - NATIVE_DECIMALS);

const INT = /^-?\d+$/;

/** Base units -> decimal string, exact. Unknown/invalid -> "—" (unavailable is not zero). */
export function units(v: string | bigint | null | undefined, decimals: number): string {
  if (v == null) return "—";
  const str = typeof v === "bigint" ? v.toString() : v;
  if (!INT.test(str) || !Number.isInteger(decimals) || decimals < 0) return "—";
  const neg = str.startsWith("-");
  const s = (neg ? str.slice(1) : str).padStart(decimals + 1, "0");
  const i = s.slice(0, s.length - decimals).replace(/^0+(?=\d)/, "");
  const f = decimals ? s.slice(-decimals).replace(/0+$/, "") : "";
  return `${neg ? "-" : ""}${i}${f ? `.${f}` : ""}`;
}

/** Group the integer part with thin separators and cap the fraction for display (truncates, never rounds up). */
export function pretty(decimal: string, maxFraction = 4): string {
  if (decimal === "—") return decimal;
  const neg = decimal.startsWith("-");
  const [i = "0", f = ""] = (neg ? decimal.slice(1) : decimal).split(".");
  const grouped = i.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = f.slice(0, maxFraction).replace(/0+$/, "");
  const cut = f.length > maxFraction && /[1-9]/.test(f.slice(maxFraction));
  const out = `${grouped}${frac ? `.${frac}` : ""}`;
  return `${neg ? "-" : ""}${out === "0" && cut ? "<0." + "0".repeat(maxFraction - 1) + "1" : out}`;
}

/** Display helper: base units with decimals, grouped and truncated. */
export const amount = (v: string | bigint | null | undefined, decimals: number, maxFraction = 4) =>
  pretty(units(v, decimals), maxFraction);

/** Parse a user-typed decimal into base units; refuses more decimals than the token has. */
export function parseAmount(text: string, decimals: number): bigint {
  const t = text.trim();
  if (!/^\d{1,40}(\.\d+)?$/.test(t)) throw new Error("Enter a positive decimal number.");
  const [i, f = ""] = t.split(".");
  if (f.length > decimals)
    throw new Error(`At most ${decimals} decimal places are allowed for this asset.`);
  return BigInt(i + f.padEnd(decimals, "0"));
}

/** Native base units (14 dp) -> KVM/EVM wei (18 dp). Always exact. */
export const nativeToEvm = (native: bigint): bigint => native * EVM_PER_NATIVE;

/** KVM/EVM wei -> native base units. Throws when the amount is not representable natively (no silent rounding). */
export function evmToNative(wei: bigint): bigint {
  if (wei < 0n) throw new Error("Negative amount.");
  if (wei % EVM_PER_NATIVE !== 0n)
    throw new Error(
      `Not representable on Portaldot native: ${wei} wei is not a multiple of ${EVM_PER_NATIVE} (14 native vs 18 EVM decimals).`,
    );
  return wei / EVM_PER_NATIVE;
}

export const pct = (bps: string | number | bigint | null | undefined) =>
  bps == null || bps === "" ? "—" : `${(Number(bps) / 100).toFixed(2)}%`;

export const short = (a: string, head = 6, tail = 4) =>
  a.length <= head + tail + 1 ? a : `${a.slice(0, head)}…${a.slice(-tail)}`;

export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** Mid price of one whole asset unit in whole native units, as a decimal string with `dp` places (exact integer math). */
export function midPrice(
  nativeReserve: string,
  assetReserve: string,
  assetDecimals: number,
  dp = 8,
): string {
  const n = BigInt(nativeReserve);
  const a = BigInt(assetReserve);
  if (n <= 0n || a <= 0n) return "—";
  // (n / 10^14) / (a / 10^d) = n * 10^d / (a * 10^14)
  const scaled = (n * 10n ** BigInt(assetDecimals) * 10n ** BigInt(dp)) / (a * 10n ** 14n);
  return units(scaled, dp);
}
