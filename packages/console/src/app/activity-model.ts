// Activity and alerts: derived only from real records (credit loans read from the chain by the SEAM API, live
// Assets-pallet allowances, and the swap journal this browser keeps). Nothing here is invented or estimated.
import type { LoanView } from "./api";
import type { NativeSwapRow } from "../lib/native-swap-store";
import { sameWalletAccount } from "../lib/extensionsigner";
import { short } from "./format";

export type AlertTone = "critical" | "warning" | "info";
export interface Alert {
  id: string;
  tone: AlertTone;
  title: string;
  body: string;
  /** Module that resolves it. */
  module: "credit" | "shield" | "swap";
}
export interface ApprovalLike {
  assetId: number;
  delegate: string;
  amount: string;
  ownerKind?: "native" | "kvm";
}

const UNLIMITED = 2n ** 127n;
const DAY = 86_400;

export function duration(seconds: number): string {
  const s = Math.abs(Math.trunc(seconds));
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min`;
  if (s < 2 * DAY) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / DAY)} days`;
}

/** Loan alerts for one revive (H160) account. secondsToMaturity is negative after maturity. */
export function loanAlerts(loans: LoanView[], h160: string): Alert[] {
  const me = h160.toLowerCase();
  const out: Alert[] = [];
  for (const l of loans) {
    const borrower = l.borrower?.toLowerCase() === me;
    const lender = l.lender?.toLowerCase() === me;
    const left = l.secondsToMaturity == null ? null : Number(l.secondsToMaturity);
    if (borrower && l.phase === "claimable-default")
      out.push({
        id: `loan-${l.id}-default`,
        tone: "critical",
        title: `Loan #${l.id} is past its grace period`,
        body: "The lender can now claim all of your collateral. Repay immediately if the loan is still open.",
        module: "credit",
      });
    else if (borrower && l.phase === "in-grace")
      out.push({
        id: `loan-${l.id}-grace`,
        tone: "critical",
        title: `Loan #${l.id} is overdue`,
        body: `It matured ${left == null ? "" : `${duration(left)} ago `}and is in its grace period. Repay before the grace period ends to keep your collateral.`,
        module: "credit",
      });
    else if (borrower && l.phase === "current" && left != null && left <= 3 * DAY)
      out.push({
        id: `loan-${l.id}-due`,
        tone: "warning",
        title: `Loan #${l.id} is due in ${duration(left)}`,
        body: "Principal plus the fixed interest is due in full at maturity.",
        module: "credit",
      });
    else if (lender && l.phase === "claimable-default")
      out.push({
        id: `loan-${l.id}-claim`,
        tone: "info",
        title: `You can claim the collateral of loan #${l.id}`,
        body: "The borrower did not repay within the grace period.",
        module: "credit",
      });
    else if (l.phase === "open-expired" && (borrower || lender))
      out.push({
        id: `loan-${l.id}-expired`,
        tone: "info",
        title: `Your listing #${l.id} expired unfilled`,
        body: "Cancel it to release the locked funds.",
        module: "credit",
      });
  }
  return out;
}

export function approvalAlerts(approvals: ApprovalLike[]): Alert[] {
  return approvals.map((a) => {
    const unlimited = BigInt(a.amount) >= UNLIMITED;
    const source = a.ownerKind === "kvm" ? "your KVM account" : "your Portaldot account";
    return {
      id: `approval-${a.ownerKind ?? "native"}-${a.assetId}-${a.delegate}`,
      tone: unlimited ? "critical" : "warning",
      title: unlimited
        ? `Unlimited allowance on asset ${a.assetId}`
        : `Open allowance on asset ${a.assetId}`,
      body: unlimited
        ? `${short(a.delegate)} can spend all of this asset from ${source}. Review this allowance in Shield.`
        : `${short(a.delegate)} can spend up to ${BigInt(a.amount).toLocaleString("en-US")} base units from ${source}.`,
      module: "shield",
    } satisfies Alert;
  });
}

const RANK: Record<AlertTone, number> = { critical: 0, warning: 1, info: 2 };
export const sortAlerts = (a: Alert[]) =>
  [...a].sort((x, y) => RANK[x.tone] - RANK[y.tone] || x.id.localeCompare(y.id));

export interface SwapActivity {
  id: string;
  at: number;
  state: NativeSwapRow["state"];
  label: string;
  direction: string;
  hash?: string;
  block?: number;
  note?: string;
}
const STATE_LABEL: Record<NativeSwapRow["state"], string> = {
  signing: "Waiting for wallet",
  not_sent: "Not sent",
  submitted: "Submitted, not yet verified",
  uncertain: "Unknown, check the chain",
  verified: "Verified on chain",
  reverted: "Failed on chain",
  expired: "Quote expired",
};

/** Swap journal rows for one signer, newest first. Pending or uncertain rows also become alerts. */
export function swapActivity(rows: NativeSwapRow[], signer: string | null): SwapActivity[] {
  if (!signer) return [];
  return rows
    .filter((r) => sameWalletAccount(r.plan.signer, signer))
    .map((r) => ({
      id: r.plan.id,
      at: r.plan.createdAt,
      state: r.state,
      label: STATE_LABEL[r.state],
      direction: r.plan.reverse
        ? `asset ${r.plan.assetId} → tPOT`
        : `tPOT → asset ${r.plan.assetId}`,
      ...(r.hash ? { hash: r.hash } : {}),
      ...(r.verification?.block ? { block: r.verification.block.number } : {}),
      ...(r.note ? { note: r.note } : {}),
    }))
    .sort((a, b) => b.at - a.at);
}

export function swapAlerts(items: SwapActivity[]): Alert[] {
  return items
    .filter((s) => s.state === "uncertain" || s.state === "submitted" || s.state === "signing")
    .map((s) => ({
      id: `swap-${s.id}`,
      tone: s.state === "uncertain" ? "warning" : "info",
      title:
        s.state === "signing"
          ? "A swap is waiting for your wallet"
          : s.state === "uncertain"
            ? "A swap's outcome is unknown"
            : "A swap is waiting for verification",
      body:
        s.state === "signing"
          ? `${s.direction}. Check your wallet for a pending request before starting another swap.`
          : `${s.direction}. Open Swap to check the chain. Avoid signing again while the outcome is unknown.`,
      module: "swap",
    }));
}
