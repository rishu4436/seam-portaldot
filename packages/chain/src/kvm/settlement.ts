/**
 * Settlement status for every SEAM receipt (§37.6): an event alone, a best-block receipt or a successful simulation
 * is never enough. Statuses are distinct and ordered; only `outcome-verified` means the financial postcondition held
 * on a finalized block.
 */
export type SettlementStatus =
  "submitted" | "included" | "finalized" | "outcome-verified" | "failed" | "recovery-required";

export interface SettlementRecord {
  status: SettlementStatus;
  txHash: `0x${string}`;
  blockNumber?: bigint;
  blockHash?: `0x${string}`;
  finalizedHead?: bigint;
  reason?: string;
  postcondition?: { ok: boolean; detail: string };
}

export interface SettlementInputs {
  txHash: `0x${string}`;
  /** null = no receipt yet. */
  receipt: { status: "success" | "reverted"; blockNumber: bigint; blockHash: `0x${string}` } | null;
  /** Canonical hash at receipt.blockNumber, read again when judging finality (reorg check). */
  canonicalHashAtBlock?: `0x${string}` | null;
  finalizedHead: bigint;
  /** Evaluated only once finalized; undefined = no postcondition supplied (stays `finalized`). */
  postcondition?: { ok: boolean; detail: string };
  /** The tx was seen before but its block is no longer canonical, or it vanished after inclusion. */
  previouslyIncluded?: boolean;
}

export function judgeSettlement(i: SettlementInputs): SettlementRecord {
  const base = { txHash: i.txHash, finalizedHead: i.finalizedHead };
  if (!i.receipt)
    return i.previouslyIncluded
      ? {
          ...base,
          status: "recovery-required",
          reason: "receipt disappeared after inclusion (reorg?)",
        }
      : { ...base, status: "submitted" };
  const r = { ...base, blockNumber: i.receipt.blockNumber, blockHash: i.receipt.blockHash };
  if (
    i.canonicalHashAtBlock &&
    i.canonicalHashAtBlock.toLowerCase() !== i.receipt.blockHash.toLowerCase()
  )
    return { ...r, status: "recovery-required", reason: "receipt block is not canonical" };
  if (i.receipt.status === "reverted") return { ...r, status: "failed", reason: "reverted" };
  if (i.receipt.blockNumber > i.finalizedHead) return { ...r, status: "included" };
  if (!i.postcondition) return { ...r, status: "finalized" };
  return i.postcondition.ok
    ? { ...r, status: "outcome-verified", postcondition: i.postcondition }
    : {
        ...r,
        status: "recovery-required",
        postcondition: i.postcondition,
        reason: "postcondition failed",
      };
}
