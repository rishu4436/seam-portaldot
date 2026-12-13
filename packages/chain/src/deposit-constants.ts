/**
 * Portaldot V3 contract storage-deposit constants, keyed by runtime spec version (planck, 14 decimals).
 *
 * Read from runtime metadata: spec 3002 = 0.06 / 0.15 tPOT, spec 3003 = 0.012 / 0.03 tPOT (Revive and Contracts).
 * Unknown specs return undefined so callers stay fail-closed instead of guessing a deposit.
 */
export interface DepositConstants {
  readonly specVersion: number;
  readonly depositPerByte: bigint;
  readonly depositPerItem: bigint;
  /** Percent of the code deposit locked on top of it (codeHashLockupDepositPercent / 1e6). */
  readonly codeHashLockupPercent: bigint;
}

export const V3_DEPOSIT_CONSTANTS: Readonly<Record<number, DepositConstants>> = Object.freeze({
  3002: Object.freeze({
    specVersion: 3002,
    depositPerByte: 6_000_000_000_000n,
    depositPerItem: 15_000_000_000_000n,
    codeHashLockupPercent: 30n,
  }),
  3003: Object.freeze({
    specVersion: 3003,
    depositPerByte: 1_200_000_000_000n,
    depositPerItem: 3_000_000_000_000n,
    codeHashLockupPercent: 30n,
  }),
});

export function depositConstantsForSpec(
  specVersion: number | undefined,
): DepositConstants | undefined {
  return specVersion === undefined ? undefined : V3_DEPOSIT_CONSTANTS[specVersion];
}

/**
 * Upper bound of a code upload's deposit for a reviewed spec: one item plus every code byte, plus the code-hash
 * lockup. Undefined for specs that were not reviewed.
 */
export function codeDepositUpperBoundForSpec(
  codeBytes: number,
  specVersion: number,
): bigint | undefined {
  const c = depositConstantsForSpec(specVersion);
  if (!c) return undefined;
  if (!Number.isInteger(codeBytes) || codeBytes < 0)
    throw new Error("codeBytes must be a non-negative integer");
  const base = c.depositPerItem + c.depositPerByte * BigInt(codeBytes);
  return base + (base * c.codeHashLockupPercent) / 100n;
}

/**
 * Planning estimate (not a quote) of a Revive `instantiate_with_code` storage deposit, from the spec 3003
 * measurement of two fresh-code contracts (evidence/testnet-v3/seam2/deposit-measure-1797154148.json):
 *   spec 3003: ≈ 1.2855 tPOT fixed + 0.0156 tPOT per uploaded code byte (depositPerByte × 1.3 lockup);
 *   spec 3002: ≈ 13.5 tPOT fixed + 0.078 tPOT per runtime byte (SeamP2PCredit / Counter measurements).
 * Always confirm with a dry run before signing.
 */
export function estimateReviveInstantiateDeposit(
  specVersion: number,
  bytes: { codeBytes: number; runtimeBytes?: number },
): bigint | undefined {
  const n = (x: number) => {
    if (!Number.isInteger(x) || x < 0) throw new Error("byte counts must be non-negative integers");
    return BigInt(x);
  };
  if (specVersion === 3003) return 128_550_000_000_000n + 1_560_000_000_000n * n(bytes.codeBytes);
  if (specVersion === 3002)
    return 1_350_000_000_000_000n + 7_800_000_000_000n * n(bytes.runtimeBytes ?? bytes.codeBytes);
  return undefined;
}
