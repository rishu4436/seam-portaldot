/**
 * Lending position mathematics: collateral value, debt, health factor, LTV, borrowing power,
 * liquidation price and interest accrual. All values are exact (bigint); prices are WAD quote
 * currency per whole token; thresholds and factors are basis points.
 */
import {
  BPS,
  DecimalError,
  WAD,
  divRound,
  mulDiv,
  pow10,
  valueOf,
  wadMul,
  wadPow,
} from "./decimal.js";

export interface CollateralLeg {
  assetId: string;
  amount: bigint;
  decimals: number;
  priceWad: bigint;
  /** Maximum loan-to-value used for new borrowing, in bps. */
  ltvBps: bigint;
  /** Liquidation threshold in bps (must be >= ltvBps). */
  liquidationThresholdBps: bigint;
}

export interface DebtLeg {
  assetId: string;
  amount: bigint;
  decimals: number;
  priceWad: bigint;
}

export interface CreditPosition {
  collateral: CollateralLeg[];
  debt: DebtLeg[];
}

export interface CreditSummary {
  collateralValueWad: bigint;
  /** Collateral value weighted by liquidation threshold. */
  liquidationValueWad: bigint;
  /** Collateral value weighted by LTV (maximum borrowable). */
  borrowLimitWad: bigint;
  debtValueWad: bigint;
  /** WAD health factor; null when there is no debt (no liquidation risk from this position). */
  healthFactorWad: bigint | null;
  /** Current LTV in bps; null when there is no collateral. */
  currentLtvBps: bigint | null;
  /** Remaining borrowing power in quote currency, never negative. */
  availableToBorrowWad: bigint;
  liquidatable: boolean;
}

function validate(position: CreditPosition): void {
  for (const c of position.collateral) {
    if (c.amount < 0n || c.priceWad < 0n)
      throw new DecimalError(`negative collateral ${c.assetId}`);
    if (c.ltvBps < 0n || c.ltvBps > BPS) throw new DecimalError(`invalid LTV for ${c.assetId}`);
    if (c.liquidationThresholdBps < c.ltvBps || c.liquidationThresholdBps > BPS) {
      throw new DecimalError(`liquidation threshold must be between LTV and 100% for ${c.assetId}`);
    }
  }
  for (const d of position.debt) {
    if (d.amount < 0n || d.priceWad < 0n) throw new DecimalError(`negative debt ${d.assetId}`);
  }
}

export function summarizeCredit(position: CreditPosition): CreditSummary {
  validate(position);
  let collateralValueWad = 0n;
  let liquidationValueWad = 0n;
  let borrowLimitWad = 0n;
  for (const c of position.collateral) {
    const v = valueOf(c.amount, c.decimals, c.priceWad);
    collateralValueWad += v;
    liquidationValueWad += mulDiv(v, c.liquidationThresholdBps, BPS);
    borrowLimitWad += mulDiv(v, c.ltvBps, BPS);
  }
  // Debt is rounded up: understating debt would overstate safety.
  let debtValueWad = 0n;
  for (const d of position.debt) {
    debtValueWad += mulDiv(d.amount, d.priceWad, pow10(d.decimals), "up");
  }
  const healthFactorWad =
    debtValueWad === 0n ? null : mulDiv(liquidationValueWad, WAD, debtValueWad, "down");
  const currentLtvBps =
    collateralValueWad === 0n ? null : mulDiv(debtValueWad, BPS, collateralValueWad, "up");
  const availableToBorrowWad = borrowLimitWad > debtValueWad ? borrowLimitWad - debtValueWad : 0n;
  return {
    collateralValueWad,
    liquidationValueWad,
    borrowLimitWad,
    debtValueWad,
    healthFactorWad,
    currentLtvBps,
    availableToBorrowWad,
    liquidatable: healthFactorWad !== null && healthFactorWad < WAD,
  };
}

/**
 * Price of `assetId` (WAD) at which the health factor reaches exactly 1, holding every other
 * price constant. Returns null when the position cannot be liquidated by a fall in that asset
 * (no debt, or the asset is not collateral), and 0n when the rest of the collateral already
 * covers the debt at any price of this asset.
 */
export function liquidationPrice(position: CreditPosition, assetId: string): bigint | null {
  const leg = position.collateral.find((c) => c.assetId === assetId);
  if (!leg || leg.amount === 0n) return null;
  const others = { ...position, collateral: position.collateral.filter((c) => c !== leg) };
  const base = summarizeCredit(others);
  const full = summarizeCredit(position);
  if (full.debtValueWad === 0n) return null;
  const shortfall = full.debtValueWad - base.liquidationValueWad;
  if (shortfall <= 0n) return 0n;
  // amount * price / 10^dec * LT / BPS = shortfall  =>  price = shortfall * 10^dec * BPS / (amount * LT)
  if (leg.liquidationThresholdBps === 0n) return null;
  return divRound(
    shortfall * pow10(leg.decimals) * BPS,
    leg.amount * leg.liquidationThresholdBps,
    "up",
  );
}

/** Maximum additional debt (in base units of `debt`) that keeps health factor >= targetHfWad. */
export function maxBorrowForHealthFactor(
  position: CreditPosition,
  debt: Omit<DebtLeg, "amount">,
  targetHfWad: bigint,
): bigint {
  if (targetHfWad < WAD) throw new DecimalError("target health factor must be at least 1.0");
  if (debt.priceWad <= 0n) throw new DecimalError("debt price must be positive");
  const s = summarizeCredit(position);
  // liquidationValue / (debt + x) >= target  =>  x <= liquidationValue / target - debt
  const maxDebtValue = mulDiv(s.liquidationValueWad, WAD, targetHfWad, "down");
  const byHf = maxDebtValue - s.debtValueWad;
  const room = byHf < s.availableToBorrowWad ? byHf : s.availableToBorrowWad;
  if (room <= 0n) return 0n;
  return mulDiv(room, pow10(debt.decimals), debt.priceWad, "down");
}

export const SECONDS_PER_YEAR = 31_536_000n;

/** Simple interest on `principal` at `aprWad` for `seconds`. Rounded up (owed by the borrower). */
export function simpleInterest(principal: bigint, aprWad: bigint, seconds: bigint): bigint {
  if (principal < 0n || aprWad < 0n || seconds < 0n) throw new DecimalError("negative input");
  return divRound(principal * aprWad * seconds, WAD * SECONDS_PER_YEAR, "up");
}

/**
 * Interest compounded every `compoundSeconds` (e.g. 1 for per-second, 86400 for daily) over
 * `seconds`. Partial final periods accrue simple interest. Rounded up.
 */
export function compoundInterest(
  principal: bigint,
  aprWad: bigint,
  seconds: bigint,
  compoundSeconds: bigint,
): bigint {
  if (compoundSeconds <= 0n) throw new DecimalError("compounding period must be positive");
  if (principal < 0n || aprWad < 0n || seconds < 0n) throw new DecimalError("negative input");
  const periods = seconds / compoundSeconds;
  const rest = seconds % compoundSeconds;
  const ratePerPeriod = mulDiv(aprWad, compoundSeconds, SECONDS_PER_YEAR);
  const growth = wadPow(WAD + ratePerPeriod, periods);
  const afterPeriods = mulDiv(principal, growth, WAD, "up");
  const tail = simpleInterest(afterPeriods, aprWad, rest);
  return afterPeriods + tail - principal;
}

/** Health factor after applying multiplicative price shocks (WAD, e.g. 0.8e18 = -20%). */
export function shockedSummary(
  position: CreditPosition,
  priceMultipliersWad: Record<string, bigint>,
): CreditSummary {
  const shock = (assetId: string, price: bigint) =>
    priceMultipliersWad[assetId] === undefined
      ? price
      : wadMul(price, priceMultipliersWad[assetId]);
  return summarizeCredit({
    collateral: position.collateral.map((c) => ({ ...c, priceWad: shock(c.assetId, c.priceWad) })),
    debt: position.debt.map((d) => ({ ...d, priceWad: shock(d.assetId, d.priceWad) })),
  });
}
