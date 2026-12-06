/**
 * Convert a provider JSON number into WAD using its shortest round-trip decimal representation
 * (so 0.1 becomes exactly 0.1e18, not 0.1000000000000000055e18). Digits beyond 18 decimals are
 * truncated. Market data only: never use for settlement amounts.
 */
export function numberToWad(n: number): bigint {
  if (!Number.isFinite(n)) throw new Error(`non-finite price ${n}`);
  if (n < 0) throw new Error(`negative price ${n}`);
  const m = /^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(n));
  if (!m) throw new Error(`unparseable number ${n}`);
  const [, whole, frac = "", exp = "0"] = m;
  const digits = BigInt(whole + frac);
  const scale = 18 + Number(exp) - frac.length;
  if (scale >= 0) return digits * 10n ** BigInt(scale);
  return digits / 10n ** BigInt(-scale);
}
