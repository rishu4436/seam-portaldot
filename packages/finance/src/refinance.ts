/**
 * Refinancing comparison: interest saved versus one-time costs, break-even and the change in
 * liquidation risk. Atomic refinancing is never assumed; `atomic` must come from verified evidence.
 */
import { DecimalError, WAD, divRound } from "./decimal.js";
import { SECONDS_PER_YEAR } from "./credit.js";

export interface LoanTerms {
  label: string;
  /** Outstanding principal in quote-currency WAD. */
  principalWad: bigint;
  aprWad: bigint;
  /** Health factor of the position under these terms (WAD), null if no liquidation exists. */
  healthFactorWad: bigint | null;
}

export interface RefinanceCosts {
  originationFeeWad: bigint;
  gasWad: bigint;
  slippageWad: bigint;
  bridgeOrExitFeeWad: bigint;
}

export interface RefinanceInput {
  current: LoanTerms;
  candidate: LoanTerms;
  costs: RefinanceCosts;
  horizonSeconds: bigint;
  minNetSavingsWad: bigint;
  /** Only true when end-to-end atomic execution has been verified for this route. */
  atomicVerified: boolean;
}

export interface RefinanceResult {
  interestCurrentWad: bigint;
  interestCandidateWad: bigint;
  totalCostsWad: bigint;
  netSavingsWad: bigint;
  breakEvenSeconds: bigint | null;
  healthFactorChangeWad: bigint | null;
  riskIncreases: boolean;
  recommend: boolean;
  execution: "atomic" | "multi-step";
  reasons: string[];
}

export function compareRefinance(input: RefinanceInput): RefinanceResult {
  const { current, candidate, costs } = input;
  if (input.horizonSeconds <= 0n) throw new DecimalError("horizon must be positive");
  for (const v of Object.values(costs)) if (v < 0n) throw new DecimalError("negative cost");
  const interest = (t: LoanTerms) =>
    divRound(t.principalWad * t.aprWad * input.horizonSeconds, WAD * SECONDS_PER_YEAR, "up");
  const interestCurrentWad = interest(current);
  const interestCandidateWad = interest(candidate);
  const totalCostsWad =
    costs.originationFeeWad + costs.gasWad + costs.slippageWad + costs.bridgeOrExitFeeWad;
  const netSavingsWad = interestCurrentWad - interestCandidateWad - totalCostsWad;
  const savingPerYear =
    current.principalWad * current.aprWad - candidate.principalWad * candidate.aprWad;
  const breakEvenSeconds =
    savingPerYear <= 0n
      ? null
      : divRound(totalCostsWad * WAD * SECONDS_PER_YEAR, savingPerYear, "up");
  const healthFactorChangeWad =
    current.healthFactorWad === null || candidate.healthFactorWad === null
      ? null
      : candidate.healthFactorWad - current.healthFactorWad;
  const riskIncreases =
    candidate.healthFactorWad !== null &&
    (current.healthFactorWad === null || candidate.healthFactorWad < current.healthFactorWad);
  const reasons: string[] = [];
  if (netSavingsWad < input.minNetSavingsWad) reasons.push("net savings below threshold");
  if (riskIncreases) reasons.push("liquidation risk increases");
  if (candidate.healthFactorWad !== null && candidate.healthFactorWad < WAD) {
    reasons.push("candidate position would be liquidatable");
  }
  if (!input.atomicVerified)
    reasons.push("not atomic: executes as separate steps with interim exposure");
  const blocking = reasons.filter((r) => !r.startsWith("not atomic"));
  return {
    interestCurrentWad,
    interestCandidateWad,
    totalCostsWad,
    netSavingsWad,
    breakEvenSeconds,
    healthFactorChangeWad,
    riskIncreases,
    recommend: blocking.length === 0,
    execution: input.atomicVerified ? "atomic" : "multi-step",
    reasons,
  };
}
