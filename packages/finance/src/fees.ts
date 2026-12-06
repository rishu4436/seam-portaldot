/**
 * SEAM execution fee configuration. Fees are disabled by default and can only be activated with
 * an explicit owner authorization reference; every fee is itemised before approval.
 */
import { BPS, DecimalError, mulDiv } from "./decimal.js";

export interface FeeConfig {
  enabled: boolean;
  executionFeeBps: bigint;
  /** Hard ceiling enforced in code regardless of config. */
  maxExecutionFeeBps: bigint;
  /** Required when enabled: reference to the owner's authorization record. */
  ownerAuthorizationRef?: string;
  recipient?: string;
}

export const DEFAULT_FEE_CONFIG: FeeConfig = Object.freeze({
  enabled: false,
  executionFeeBps: 0n,
  maxExecutionFeeBps: 30n,
});

export interface FeeLine {
  kind: "network" | "protocol" | "seam" | "bridge";
  label: string;
  amount: bigint;
  asset: string;
}

export interface FeeBreakdown {
  lines: FeeLine[];
  seamFee: bigint;
  seamFeeActive: boolean;
}

export function validateFeeConfig(c: FeeConfig): void {
  if (c.executionFeeBps < 0n) throw new DecimalError("negative fee");
  if (c.executionFeeBps > c.maxExecutionFeeBps) throw new DecimalError("fee exceeds ceiling");
  if (c.maxExecutionFeeBps > 100n) throw new DecimalError("fee ceiling above 1% is not allowed");
  if (c.enabled && (!c.ownerAuthorizationRef || !c.recipient)) {
    throw new DecimalError(
      "an enabled fee requires an owner authorization reference and recipient",
    );
  }
}

export function quoteFees(
  notional: bigint,
  asset: string,
  externalFees: FeeLine[],
  config: FeeConfig = DEFAULT_FEE_CONFIG,
): FeeBreakdown {
  validateFeeConfig(config);
  const seamFee = config.enabled ? mulDiv(notional, config.executionFeeBps, BPS, "down") : 0n;
  const lines = [...externalFees];
  if (config.enabled)
    lines.push({ kind: "seam", label: "SEAM execution fee", amount: seamFee, asset });
  return { lines, seamFee, seamFeeActive: config.enabled };
}
