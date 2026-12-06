/**
 * Durable cross-chain transfer state machine. Source finality alone is never completion; a
 * transfer is COMPLETED only after the destination is finalized and the received amount verified.
 */

export const BRIDGE_STATES = [
  "CREATED",
  "SOURCE_AUTHORIZED",
  "SOURCE_SUBMITTED",
  "SOURCE_FINALIZED",
  "RELAY_PENDING",
  "DESTINATION_PENDING",
  "DESTINATION_FINALIZED",
  "COMPLETED",
  "FAILED",
  "RECOVERY_REQUIRED",
] as const;
export type BridgeState = (typeof BRIDGE_STATES)[number];

const NEXT: Record<BridgeState, BridgeState[]> = {
  CREATED: ["SOURCE_AUTHORIZED", "FAILED"],
  SOURCE_AUTHORIZED: ["SOURCE_SUBMITTED", "FAILED"],
  SOURCE_SUBMITTED: ["SOURCE_FINALIZED", "FAILED", "RECOVERY_REQUIRED"],
  SOURCE_FINALIZED: ["RELAY_PENDING", "RECOVERY_REQUIRED"],
  RELAY_PENDING: ["DESTINATION_PENDING", "RECOVERY_REQUIRED"],
  DESTINATION_PENDING: ["DESTINATION_FINALIZED", "RECOVERY_REQUIRED"],
  DESTINATION_FINALIZED: ["COMPLETED", "RECOVERY_REQUIRED"],
  COMPLETED: [],
  // Funds that never left the source can fail cleanly; once the source is final they need recovery.
  FAILED: [],
  RECOVERY_REQUIRED: ["RELAY_PENDING", "DESTINATION_PENDING", "COMPLETED"],
};

export interface BridgeTransfer {
  id: string;
  route: string;
  sourceNetwork: string;
  destinationNetwork: string;
  asset: string;
  amount: string;
  minDestinationAmount: string;
  recipient: string;
  state: BridgeState;
  sourceTxHash?: string;
  destinationTxHash?: string;
  receivedAmount?: string;
  updatedAt: number;
  /** Deadline for the current stage, unix ms; exceeded stages move to RECOVERY_REQUIRED. */
  stageDeadline?: number;
  history: { state: BridgeState; at: number; note?: string }[];
}

export class BridgeStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BridgeStateError";
  }
}

export function createTransfer(
  t: Omit<BridgeTransfer, "state" | "history" | "updatedAt">,
  now: number,
): BridgeTransfer {
  if (!/^(0|[1-9]\d*)$/.test(t.amount) || !/^(0|[1-9]\d*)$/.test(t.minDestinationAmount))
    throw new BridgeStateError("amounts must be integer strings");
  if (BigInt(t.minDestinationAmount) > BigInt(t.amount))
    throw new BridgeStateError("minimum destination amount exceeds the amount sent");
  if (t.sourceNetwork === t.destinationNetwork)
    throw new BridgeStateError("source and destination must differ");
  return { ...t, state: "CREATED", updatedAt: now, history: [{ state: "CREATED", at: now }] };
}

export interface TransitionInput {
  to: BridgeState;
  now: number;
  note?: string;
  sourceTxHash?: string;
  destinationTxHash?: string;
  receivedAmount?: string;
  stageDeadline?: number;
}

export function transition(t: BridgeTransfer, i: TransitionInput): BridgeTransfer {
  if (!NEXT[t.state].includes(i.to))
    throw new BridgeStateError(`illegal transition ${t.state} -> ${i.to}`);
  const next: BridgeTransfer = { ...t, history: [...t.history] };
  if (i.to === "SOURCE_SUBMITTED") {
    if (!i.sourceTxHash) throw new BridgeStateError("source tx hash required");
    next.sourceTxHash = i.sourceTxHash;
  }
  if (i.to === "FAILED" && t.state === "SOURCE_SUBMITTED") {
    // Only allowed when the source transaction is proven not to have executed.
    if (!i.note?.startsWith("source-reverted"))
      throw new BridgeStateError(
        "a submitted transfer can only FAIL with proof the source reverted; otherwise use RECOVERY_REQUIRED",
      );
  }
  if (i.to === "DESTINATION_PENDING" && i.destinationTxHash)
    next.destinationTxHash = i.destinationTxHash;
  if (i.to === "DESTINATION_FINALIZED") {
    if (!i.destinationTxHash && !next.destinationTxHash)
      throw new BridgeStateError("destination tx hash required");
    if (!i.receivedAmount || !/^(0|[1-9]\d*)$/.test(i.receivedAmount))
      throw new BridgeStateError("received amount required");
    next.destinationTxHash = i.destinationTxHash ?? next.destinationTxHash;
    next.receivedAmount = i.receivedAmount;
  }
  if (i.to === "COMPLETED") {
    if (!next.receivedAmount || !next.destinationTxHash)
      throw new BridgeStateError("completion needs a finalized destination receipt");
    if (BigInt(next.receivedAmount) < BigInt(t.minDestinationAmount)) {
      throw new BridgeStateError(
        "received amount is below the guaranteed minimum; move to RECOVERY_REQUIRED",
      );
    }
  }
  next.state = i.to;
  next.updatedAt = i.now;
  next.stageDeadline = i.stageDeadline;
  next.history.push({ state: i.to, at: i.now, note: i.note });
  return next;
}

/** Move overdue in-flight transfers to RECOVERY_REQUIRED (to be run by a durable worker). */
export function sweepDeadlines(transfers: BridgeTransfer[], now: number): BridgeTransfer[] {
  return transfers.map((t) =>
    t.stageDeadline !== undefined &&
    now > t.stageDeadline &&
    NEXT[t.state].includes("RECOVERY_REQUIRED")
      ? transition(t, {
          to: "RECOVERY_REQUIRED",
          now,
          note: `stage ${t.state} exceeded its deadline`,
        })
      : t,
  );
}

export function isTerminal(s: BridgeState): boolean {
  return s === "COMPLETED" || s === "FAILED";
}
