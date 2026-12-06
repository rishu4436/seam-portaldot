/**
 * Refinancing comparison for SEAM P2P credit loans.
 *
 * Interest on a SEAM loan is fixed for the whole term and is due in full even on early repayment, so refinancing
 * never reduces the old loan's interest. What it can buy is a LATER MATURITY: take a new offer now, use its principal
 * to repay the old loan in full, and owe the new loan's principal + interest at the new maturity. The comparison
 * therefore prices the term extension. Refinancing is NOT atomic: it is two separate transactions, and the new
 * offer's collateral must be posted before the old collateral is released.
 */
import { creditCalldata } from "./client.js";
import { aprBpsOf } from "./terms.js";
import type { LoanView } from "./terms.js";

export interface RefinanceBalances {
  /** Borrower's free balance of the principal token (base units). */
  principal?: bigint;
  /** Borrower's free balance per collateral token address (lower-case), base units. */
  collateral?: Record<string, bigint>;
}
export interface RefinanceOption {
  offerId: bigint;
  feasible: boolean;
  recommend: boolean;
  reasons: string[];
  newPrincipal: bigint;
  newInterest: bigint;
  newAprBps: bigint | null;
  /** Own funds needed on top of the new principal to repay the old loan in full. */
  cashShortfall: bigint;
  /** Principal left over after repaying the old loan. */
  cashSurplus: bigint;
  collateralToken: `0x${string}`;
  collateralNeeded: bigint;
  newMaturityIfTakenNow: bigint;
  /** Seconds of funding gained beyond the old loan's maturity (<= 0 means no extension). */
  extensionSeconds: bigint;
  /** New interest annualized over the extension only (what the extra time really costs), bps. */
  extensionAprBps: bigint | null;
  steps?: { what: string; to: `0x${string}`; data: `0x${string}` }[];
}
export interface RefinanceComparison {
  loanId: bigint;
  outstanding: bigint;
  oldMaturity: bigint | null;
  oldClaimableAt: bigint | null;
  phase: LoanView["phase"];
  options: RefinanceOption[];
  best: bigint | null;
  atomic: false;
  notes: string[];
}

const lower = (a: string | null) => (a ?? "").toLowerCase();

export function compareCreditRefinancing(i: {
  loan: LoanView;
  borrower: `0x${string}`;
  offers: LoanView[];
  creditContract: `0x${string}`;
  nowSec: bigint;
  balances?: RefinanceBalances;
  /** Refuse options whose extension costs more than this APR (bps). */
  maxExtensionAprBps?: bigint;
}): RefinanceComparison {
  const l = i.loan;
  const notes = [
    "Old interest is fixed and is paid in full whatever you do; refinancing only buys more time.",
    "Not atomic: two transactions. If the repayment fails after you accept the new offer, you hold both loans until you repay.",
    "The new offer's collateral must be in your wallet up front; the old collateral comes back only after the old loan is repaid.",
  ];
  const base: Omit<RefinanceComparison, "options" | "best"> = {
    loanId: l.id,
    outstanding: l.outstanding,
    oldMaturity: l.maturity,
    oldClaimableAt: l.claimableAt,
    phase: l.phase,
    atomic: false,
    notes,
  };
  if (l.state !== "active" || lower(l.borrower) !== lower(i.borrower))
    return {
      ...base,
      options: [],
      best: null,
      notes: [`Loan ${l.id} is not an active loan of yours.`, ...notes],
    };

  const options: RefinanceOption[] = [];
  for (const o of i.offers) {
    if (o.kind !== "offer" || o.state !== "open") continue;
    const reasons: string[] = [];
    if (lower(o.lender) === lower(i.borrower)) continue; // own offer
    if (lower(o.principalToken) !== lower(l.principalToken)) {
      reasons.push("lends a different token than you owe");
    }
    if (o.openUntil < i.nowSec) reasons.push("offer has expired");
    const shortfall = o.principal >= l.outstanding ? 0n : l.outstanding - o.principal;
    const surplus = o.principal > l.outstanding ? o.principal - l.outstanding : 0n;
    if (shortfall > 0n) {
      const have = i.balances?.principal;
      if (have === undefined)
        reasons.push(`needs ${shortfall} of your own principal token on top (balance unknown)`);
      else if (have < shortfall)
        reasons.push(`needs ${shortfall} of your own principal token; you have ${have}`);
    }
    const haveColl = i.balances?.collateral?.[lower(o.collateralToken)];
    if (haveColl === undefined)
      reasons.push(`needs ${o.collateral} collateral up front (balance unknown)`);
    else if (haveColl < o.collateral)
      reasons.push(`needs ${o.collateral} collateral up front; you have ${haveColl}`);
    const newMaturity = i.nowSec + o.duration;
    const extension = l.maturity === null ? 0n : newMaturity - l.maturity;
    if (extension <= 0n) reasons.push("does not extend your maturity");
    const extApr =
      extension > 0n && o.principal > 0n ? aprBpsOf(o.principal, o.interest, extension) : null;
    if (i.maxExtensionAprBps !== undefined && extApr !== null && extApr > i.maxExtensionAprBps)
      reasons.push(`extension costs ${extApr} bps APR, above your limit ${i.maxExtensionAprBps}`);
    const blocking = reasons.filter((r) => !/balance unknown/.test(r));
    const feasible = blocking.length === 0;
    const opt: RefinanceOption = {
      offerId: o.id,
      feasible,
      recommend: false,
      reasons,
      newPrincipal: o.principal,
      newInterest: o.interest,
      newAprBps: o.aprBps,
      cashShortfall: shortfall,
      cashSurplus: surplus,
      collateralToken: o.collateralToken,
      collateralNeeded: o.collateral,
      newMaturityIfTakenNow: newMaturity,
      extensionSeconds: extension,
      extensionAprBps: extApr,
    };
    if (feasible)
      opt.steps = [
        {
          what: "approve exact collateral for the new offer",
          to: o.collateralToken,
          data: creditCalldata.approve(i.creditContract, o.collateral),
        },
        { what: `accept offer ${o.id}`, to: i.creditContract, data: creditCalldata.take(o.id) },
        {
          what: `approve exact repayment of loan ${l.id}`,
          to: l.principalToken,
          data: creditCalldata.approve(i.creditContract, l.outstanding),
        },
        {
          what: `repay loan ${l.id} in full`,
          to: i.creditContract,
          data: creditCalldata.repay(l.id, l.outstanding),
        },
      ];
    options.push(opt);
  }
  // Cheapest extension first; infeasible options last. Balance-unknown options are feasible but never recommended.
  options.sort((a, b) =>
    a.feasible !== b.feasible
      ? a.feasible
        ? -1
        : 1
      : Number((a.extensionAprBps ?? 1n << 60n) - (b.extensionAprBps ?? 1n << 60n)) ||
        Number(a.offerId - b.offerId),
  );
  const best = options.find((o) => o.feasible && !o.reasons.length) ?? null;
  if (best) best.recommend = true;
  if (l.phase === "claimable-default")
    notes.unshift(
      "The lender can already claim your collateral; repaying now is the only way to keep it.",
    );
  return { ...base, options, best: best?.offerId ?? null };
}
