/**
 * AMM liquidity mathematics: constant-product impermanent loss and concentrated-liquidity
 * position composition. Accrued fees are reported separately from price-dependent value change.
 */
import { DecimalError, WAD, isqrt, mulDiv, wadDiv, wadMul, wadSqrt } from "./decimal.js";

/**
 * Impermanent loss of a 50/50 constant-product position versus holding, for a price ratio
 * r = newPrice / entryPrice (WAD). Returned as a non-positive WAD fraction (e.g. -0.0572e18).
 */
export function constantProductImpermanentLoss(priceRatioWad: bigint): bigint {
  if (priceRatioWad <= 0n) throw new DecimalError("price ratio must be positive");
  const lpOverHold = wadDiv(2n * wadSqrt(priceRatioWad), WAD + priceRatioWad);
  return lpOverHold - WAD;
}

export interface ConcentratedRange {
  /** sqrt(price) values in WAD, price = token1 per token0. */
  sqrtPriceWad: bigint;
  sqrtLowerWad: bigint;
  sqrtUpperWad: bigint;
}

export type RangeStatus = "below-range" | "in-range" | "above-range";

export function rangeStatus(r: ConcentratedRange): RangeStatus {
  if (r.sqrtLowerWad >= r.sqrtUpperWad) throw new DecimalError("lower bound must be below upper");
  if (r.sqrtPriceWad <= r.sqrtLowerWad) return "below-range";
  if (r.sqrtPriceWad >= r.sqrtUpperWad) return "above-range";
  return "in-range";
}

/**
 * Token amounts (WAD-scaled whole tokens) held by liquidity L in a range, per the standard
 * concentrated-liquidity formulas. Below range the position is all token0; above, all token1.
 */
export function concentratedAmounts(
  liquidityWad: bigint,
  r: ConcentratedRange,
): { amount0Wad: bigint; amount1Wad: bigint; status: RangeStatus } {
  const status = rangeStatus(r);
  const p =
    status === "below-range"
      ? r.sqrtLowerWad
      : status === "above-range"
        ? r.sqrtUpperWad
        : r.sqrtPriceWad;
  // amount0 = L * (sqrtB - sqrtP) / (sqrtP * sqrtB); amount1 = L * (sqrtP - sqrtA)
  const amount0Wad = wadDiv(wadMul(liquidityWad, r.sqrtUpperWad - p), wadMul(p, r.sqrtUpperWad));
  const amount1Wad = wadMul(liquidityWad, p - r.sqrtLowerWad);
  return { amount0Wad, amount1Wad, status };
}

/** sqrt of a WAD price, convenience for building ranges from plain prices. */
export function sqrtPriceWad(priceWad: bigint): bigint {
  return wadSqrt(priceWad);
}

export interface LpPerformanceInput {
  entryAmount0Wad: bigint;
  entryAmount1Wad: bigint;
  currentAmount0Wad: bigint;
  currentAmount1Wad: bigint;
  /** Price of token0 in token1 (WAD) now. */
  currentPriceWad: bigint;
  /** Fees accrued, in token1 value (WAD). */
  accruedFeesWad: bigint;
}

export interface LpPerformance {
  holdValueWad: bigint;
  positionValueWad: bigint;
  /** Price-dependent change versus holding (impermanent loss/gain), excludes fees. */
  priceEffectWad: bigint;
  accruedFeesWad: bigint;
  /** priceEffect + fees. */
  netVersusHoldWad: bigint;
}

export function lpPerformance(i: LpPerformanceInput): LpPerformance {
  const holdValueWad = wadMul(i.entryAmount0Wad, i.currentPriceWad) + i.entryAmount1Wad;
  const positionValueWad = wadMul(i.currentAmount0Wad, i.currentPriceWad) + i.currentAmount1Wad;
  const priceEffectWad = positionValueWad - holdValueWad;
  return {
    holdValueWad,
    positionValueWad,
    priceEffectWad,
    accruedFeesWad: i.accruedFeesWad,
    netVersusHoldWad: priceEffectWad + i.accruedFeesWad,
  };
}

/** Constant-product output for an exact input with fee, and price impact versus spot (WAD). */
export function constantProductQuote(
  amountIn: bigint,
  reserveIn: bigint,
  reserveOut: bigint,
  feeBps: bigint,
): { amountOut: bigint; priceImpactWad: bigint } {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n)
    throw new DecimalError("non-positive input");
  if (feeBps < 0n || feeBps >= 10_000n) throw new DecimalError("invalid fee");
  const inAfterFee = amountIn * (10_000n - feeBps);
  const amountOut = (inAfterFee * reserveOut) / (reserveIn * 10_000n + inAfterFee);
  const spotOut = mulDiv(amountIn, reserveOut, reserveIn);
  const priceImpactWad = spotOut === 0n ? WAD : wadDiv(spotOut - amountOut, spotOut);
  return { amountOut, priceImpactWad };
}

/** Minimum received after slippage tolerance (bps), rounded down. */
export function minimumReceived(amountOut: bigint, slippageBps: bigint): bigint {
  if (slippageBps < 0n || slippageBps > 10_000n) throw new DecimalError("invalid slippage");
  return (amountOut * (10_000n - slippageBps)) / 10_000n;
}

export { isqrt };
