/**
 * Portfolio accounting with provenance. Unavailable prices are reported as unavailable, never as
 * zero. Wrapper positions (LP tokens, vault shares, receipt tokens) are valued once: when a
 * wrapper is priced, the underlying legs it represents are excluded from the total.
 */
import { DecimalError, WAD, mulDiv, pow10, valueOf, wadMul } from "./decimal.js";

export interface Provenance {
  source: string;
  /** Unix seconds. */
  observedAt: number;
}

export type HoldingKind = "token" | "lp" | "vault-share" | "staked" | "collateral" | "rwa";

export interface Holding {
  id: string;
  /** Normalized asset identifier (chain + contract), never a bare ticker. */
  assetId: string;
  kind: HoldingKind;
  amount: bigint;
  decimals: number;
  price: { priceWad: bigint; provenance: Provenance } | null;
  balanceProvenance: Provenance;
  /** IDs of holdings that this wrapper already represents (to avoid double counting). */
  represents?: string[];
}

export interface DebtHolding {
  id: string;
  assetId: string;
  amount: bigint;
  decimals: number;
  price: { priceWad: bigint; provenance: Provenance } | null;
}

export interface PortfolioValuation {
  grossAssetsWad: bigint;
  debtWad: bigint;
  netWorthWad: bigint;
  /** Holdings that could not be valued; totals are lower bounds when non-empty. */
  unpriced: string[];
  /** Holdings excluded because a priced wrapper already represents them. */
  representedByWrapper: string[];
  stale: string[];
  complete: boolean;
  allocation: { assetId: string; valueWad: bigint; shareBps: bigint }[];
}

export function valuePortfolio(
  holdings: Holding[],
  debts: DebtHolding[],
  nowSeconds: number,
  maxPriceAgeSeconds: number,
): PortfolioValuation {
  const ids = new Set<string>();
  for (const h of holdings) {
    if (ids.has(h.id)) throw new DecimalError(`duplicate holding id ${h.id}`);
    ids.add(h.id);
    if (h.amount < 0n) throw new DecimalError(`negative holding ${h.id}`);
  }
  const represented = new Set<string>();
  for (const h of holdings) {
    if (h.represents && h.price) for (const r of h.represents) represented.add(r);
  }
  const unpriced: string[] = [];
  const stale: string[] = [];
  const byAsset = new Map<string, bigint>();
  let gross = 0n;
  for (const h of holdings) {
    if (represented.has(h.id)) continue;
    if (!h.price) {
      unpriced.push(h.id);
      continue;
    }
    if (nowSeconds - h.price.provenance.observedAt > maxPriceAgeSeconds) stale.push(h.id);
    const v = valueOf(h.amount, h.decimals, h.price.priceWad);
    gross += v;
    byAsset.set(h.assetId, (byAsset.get(h.assetId) ?? 0n) + v);
  }
  let debt = 0n;
  for (const d of debts) {
    if (!d.price) {
      unpriced.push(d.id);
      continue;
    }
    if (nowSeconds - d.price.provenance.observedAt > maxPriceAgeSeconds) stale.push(d.id);
    debt += mulDiv(d.amount, d.price.priceWad, pow10(d.decimals), "up");
  }
  const allocation = [...byAsset.entries()]
    .map(([assetId, valueWad]) => ({
      assetId,
      valueWad,
      shareBps: gross === 0n ? 0n : mulDiv(valueWad, 10_000n, gross),
    }))
    .sort((a, b) => (b.valueWad > a.valueWad ? 1 : b.valueWad < a.valueWad ? -1 : 0));
  return {
    grossAssetsWad: gross,
    debtWad: debt,
    netWorthWad: gross - debt,
    unpriced,
    representedByWrapper: [...represented].filter((id) => ids.has(id)),
    stale,
    complete: unpriced.length === 0 && stale.length === 0,
    allocation,
  };
}

export interface PnlLot {
  /** Units acquired (positive) or disposed (negative). */
  units: bigint;
  /** Total quote-currency cost (acquisitions) or proceeds (disposals), WAD. */
  quoteWad: bigint;
}

export interface PnlResult {
  remainingUnits: bigint;
  costBasisWad: bigint;
  realizedWad: bigint;
  unrealizedWad: bigint | null;
  /** True when disposals exceed known acquisitions (history incomplete). */
  incompleteHistory: boolean;
}

/** Average-cost P&L. Returns incompleteHistory when the record cannot support cost basis. */
export function averageCostPnl(
  lots: PnlLot[],
  currentPriceWad: bigint | null,
  decimals: number,
): PnlResult {
  let units = 0n;
  let cost = 0n;
  let realized = 0n;
  let incomplete = false;
  for (const lot of lots) {
    if (lot.units > 0n) {
      units += lot.units;
      cost += lot.quoteWad;
    } else if (lot.units < 0n) {
      const sold = -lot.units;
      if (sold > units) {
        incomplete = true;
        units = 0n;
        cost = 0n;
        continue;
      }
      const basis = mulDiv(cost, sold, units);
      realized += lot.quoteWad - basis;
      cost -= basis;
      units -= sold;
    }
  }
  const unrealized =
    currentPriceWad === null || incomplete
      ? null
      : valueOf(units, decimals, currentPriceWad) - cost;
  return {
    remainingUnits: units,
    costBasisWad: cost,
    realizedWad: realized,
    unrealizedWad: unrealized,
    incompleteHistory: incomplete,
  };
}

export interface StressScenario {
  name: string;
  /** Multiplicative price shocks by assetId, WAD (0.8e18 = -20%). */
  priceShocksWad: Record<string, bigint>;
}

export interface StressResult {
  name: string;
  before: bigint;
  after: bigint;
  changeWad: bigint;
  changeBps: bigint;
}

/** Hypothetical stress test over priced, non-represented holdings and debts. */
export function stressPortfolio(
  holdings: Holding[],
  debts: DebtHolding[],
  scenarios: StressScenario[],
  nowSeconds: number,
): StressResult[] {
  const base = valuePortfolio(holdings, debts, nowSeconds, Number.MAX_SAFE_INTEGER);
  return scenarios.map((s) => {
    const shock = <T extends { assetId: string; price: Holding["price"] }>(x: T): T => {
      const m = s.priceShocksWad[x.assetId];
      if (m === undefined || !x.price) return x;
      if (m < 0n) throw new DecimalError("price multiplier cannot be negative");
      return { ...x, price: { ...x.price, priceWad: wadMul(x.price.priceWad, m) } };
    };
    const after = valuePortfolio(
      holdings.map(shock),
      debts.map(shock),
      nowSeconds,
      Number.MAX_SAFE_INTEGER,
    );
    const changeWad = after.netWorthWad - base.netWorthWad;
    return {
      name: s.name,
      before: base.netWorthWad,
      after: after.netWorthWad,
      changeWad,
      changeBps:
        base.netWorthWad === 0n
          ? 0n
          : mulDiv(
              changeWad,
              10_000n,
              base.netWorthWad < 0n ? -base.netWorthWad : base.netWorthWad,
            ),
    };
  });
}

export const STANDARD_SCENARIOS = (volatile: string[], stables: string[]): StressScenario[] => [
  {
    name: "market -20%",
    priceShocksWad: Object.fromEntries(volatile.map((a) => [a, (WAD * 80n) / 100n])),
  },
  { name: "market -50%", priceShocksWad: Object.fromEntries(volatile.map((a) => [a, WAD / 2n])) },
  {
    name: "stablecoin depeg to 0.90",
    priceShocksWad: Object.fromEntries(stables.map((a) => [a, (WAD * 90n) / 100n])),
  },
];
