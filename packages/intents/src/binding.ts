/**
 * Authorization binding. An approval is bound to the exact intent digest and plan digest, plus
 * the material parameters the user saw (amounts, minimum received, fees, quote time, runtime).
 * Any change beyond the approved bounds invalidates the approval; re-approval is required.
 */
import { digest } from "./canonical.js";

export interface PlannedStep {
  index: number;
  action:
    | "swap"
    | "deposit"
    | "withdraw"
    | "repay"
    | "borrow"
    | "stake"
    | "unstake"
    | "transfer"
    | "approve"
    | "claim";
  protocol: string;
  /** Contract or pallet target; must be on the verified registry. */
  target: string;
  spendAsset?: string;
  spendAmount: string;
  receiveAsset?: string;
  minReceive?: string;
  feeEstimate: string;
  /** Hex of the exact call data or SCALE call the executor will submit. */
  callData: string;
}

export interface MaterialParams {
  network: string;
  runtimeSpecVersion: number;
  totalSpend: string;
  quoteObservedAt: number;
  /** Highest acceptable fee total in base units. */
  maxFeeTotal: string;
}

export interface ExecutionPlan {
  intentDigest: string;
  steps: PlannedStep[];
  material: MaterialParams;
}

export function planDigest(plan: ExecutionPlan): string {
  return digest("seam.plan/v1", plan);
}

export interface Approval {
  intentDigest: string;
  planDigest: string;
  material: MaterialParams;
  approvedBy: string;
  approvedAt: number;
  expiresAt: number;
  /** Maximum quote age at execution time, seconds. */
  maxQuoteAgeSeconds: number;
}

export function approve(
  plan: ExecutionPlan,
  approvedBy: string,
  nowSeconds: number,
  ttlSeconds: number,
  maxQuoteAgeSeconds: number,
): Approval {
  if (ttlSeconds <= 0 || ttlSeconds > 3600)
    throw new Error("approval TTL must be between 1 s and 1 h");
  return {
    intentDigest: plan.intentDigest,
    planDigest: planDigest(plan),
    material: { ...plan.material },
    approvedBy,
    approvedAt: nowSeconds,
    expiresAt: nowSeconds + ttlSeconds,
    maxQuoteAgeSeconds,
  };
}

export type ApprovalProblem =
  | "approval-expired"
  | "intent-changed"
  | "plan-changed"
  | "network-changed"
  | "runtime-changed"
  | "quote-stale"
  | "spend-increased"
  | "fee-limit-exceeded";

export interface RevalidationContext {
  plan: ExecutionPlan;
  intentDigest: string;
  liveRuntimeSpecVersion: number;
  liveNetwork: string;
  /** Fee estimate at execution time. */
  liveFeeTotal: bigint;
  nowSeconds: number;
}

/** Revalidate right before signing/submission. Returns every problem found; empty means valid. */
export function revalidateApproval(a: Approval, ctx: RevalidationContext): ApprovalProblem[] {
  const problems: ApprovalProblem[] = [];
  if (ctx.nowSeconds >= a.expiresAt) problems.push("approval-expired");
  if (ctx.intentDigest !== a.intentDigest || ctx.plan.intentDigest !== a.intentDigest)
    problems.push("intent-changed");
  if (planDigest(ctx.plan) !== a.planDigest) problems.push("plan-changed");
  if (ctx.liveNetwork !== a.material.network) problems.push("network-changed");
  if (ctx.liveRuntimeSpecVersion !== a.material.runtimeSpecVersion)
    problems.push("runtime-changed");
  if (ctx.nowSeconds - ctx.plan.material.quoteObservedAt > a.maxQuoteAgeSeconds)
    problems.push("quote-stale");
  if (BigInt(ctx.plan.material.totalSpend) > BigInt(a.material.totalSpend))
    problems.push("spend-increased");
  if (ctx.liveFeeTotal > BigInt(a.material.maxFeeTotal)) problems.push("fee-limit-exceeded");
  return problems;
}
