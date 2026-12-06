/**
 * Yield arithmetic. Base and incentive yield stay separate; estimated, variable and fixed rates
 * are labeled and never combined across unrelated opportunities.
 */
import { DecimalError, WAD, divRound, mulDiv, wadPow } from "./decimal.js";
import { SECONDS_PER_YEAR } from "./credit.js";

export type RateKind = "fixed" | "variable" | "estimated";

/** APR -> APY with `periodsPerYear` compounding. */
export function aprToApy(aprWad: bigint, periodsPerYear: bigint): bigint {
  if (periodsPerYear <= 0n) throw new DecimalError("periodsPerYear must be positive");
  if (aprWad < 0n) throw new DecimalError("negative APR");
  return wadPow(WAD + aprWad / periodsPerYear, periodsPerYear) - WAD;
}

/** APY -> APR, inverse of aprToApy, found by bisection (exact to 1 wei of WAD). */
export function apyToApr(apyWad: bigint, periodsPerYear: bigint): bigint {
  if (apyWad < 0n) throw new DecimalError("negative APY");
  let lo = 0n;
  let hi = apyWad;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if (aprToApy(mid, periodsPerYear) < apyWad) lo = mid + 1n;
    else hi = mid;
  }
  return lo;
}

export interface YieldComponent {
  /** Short description, e.g. "lending interest" or "PDT incentive". */
  label: string;
  aprWad: bigint;
  kind: RateKind;
  /** "base" is paid by borrowers/fees; "incentive" by emissions that may end. */
  source: "base" | "incentive";
  rewardAsset?: string;
  /** Unix seconds when this rate was observed; required for provenance. */
  observedAt: number;
  provider: string;
}

export interface NetYield {
  baseAprWad: bigint;
  incentiveAprWad: bigint;
  /** Annual fee drag (performance + management) expressed as APR. */
  feeAprWad: bigint;
  netAprWad: bigint;
  /** True when any component is estimated or variable. */
  variable: boolean;
  components: YieldComponent[];
  staleComponents: string[];
}

export interface FeeSchedule {
  /** Share of gross yield taken as performance fee, bps. */
  performanceFeeBps: bigint;
  /** Annual fee on principal, as WAD APR. */
  managementAprWad: bigint;
}

/**
 * Compose a single opportunity's yield. All components must belong to the same opportunity; this
 * function does not and must not add yields from unrelated positions.
 */
export function netYield(
  components: YieldComponent[],
  fees: FeeSchedule,
  nowSeconds: number,
  maxAgeSeconds: number,
): NetYield {
  let base = 0n;
  let incentive = 0n;
  const stale: string[] = [];
  for (const c of components) {
    if (c.aprWad < 0n) throw new DecimalError(`negative component ${c.label}`);
    if (nowSeconds - c.observedAt > maxAgeSeconds) stale.push(c.label);
    if (c.source === "base") base += c.aprWad;
    else incentive += c.aprWad;
  }
  const gross = base + incentive;
  const performance = mulDiv(gross, fees.performanceFeeBps, 10_000n, "up");
  const feeApr = performance + fees.managementAprWad;
  return {
    baseAprWad: base,
    incentiveAprWad: incentive,
    feeAprWad: feeApr,
    netAprWad: gross - feeApr,
    variable: components.some((c) => c.kind !== "fixed"),
    components,
    staleComponents: stale,
  };
}

/** Projected earnings on `principal` (base units) at `netAprWad` over `seconds`, simple accrual. */
export function projectedEarnings(principal: bigint, netAprWad: bigint, seconds: bigint): bigint {
  return divRound(principal * netAprWad * seconds, WAD * SECONDS_PER_YEAR, "down");
}

export interface ReallocationInput {
  principal: bigint;
  currentNetAprWad: bigint;
  candidateNetAprWad: bigint;
  /** One-time costs of moving (withdraw + deposit fees, gas, slippage) in principal units. */
  switchingCost: bigint;
  horizonSeconds: bigint;
  /** Minimum net benefit required before recommending a move, in principal units. */
  minNetBenefit: bigint;
}

export interface ReallocationDecision {
  recommend: boolean;
  grossGain: bigint;
  netBenefit: bigint;
  /** Seconds until switching costs are recovered; null if never. */
  breakEvenSeconds: bigint | null;
  reason: string;
}

export function evaluateReallocation(input: ReallocationInput): ReallocationDecision {
  const diff = input.candidateNetAprWad - input.currentNetAprWad;
  const grossGain = divRound(
    input.principal * diff * input.horizonSeconds,
    WAD * SECONDS_PER_YEAR,
    "down",
  );
  const netBenefit = grossGain - input.switchingCost;
  const perSecond = input.principal * diff;
  const breakEvenSeconds =
    perSecond <= 0n
      ? null
      : divRound(input.switchingCost * WAD * SECONDS_PER_YEAR, perSecond, "up");
  if (diff <= 0n) {
    return {
      recommend: false,
      grossGain,
      netBenefit,
      breakEvenSeconds,
      reason: "candidate does not yield more",
    };
  }
  if (netBenefit < input.minNetBenefit) {
    return {
      recommend: false,
      grossGain,
      netBenefit,
      breakEvenSeconds,
      reason: "net benefit after switching costs is below the configured minimum",
    };
  }
  return {
    recommend: true,
    grossGain,
    netBenefit,
    breakEvenSeconds,
    reason: "net benefit exceeds threshold",
  };
}
