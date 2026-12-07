// Shapes of the API's V3 portfolio (bigints arrive as decimal strings) and pure helpers over it.
import type { Json } from "./api";

export interface Holding {
  id: string;
  assetId: string;
  kind: string;
  amount: string;
  decimals: number;
  price: { priceWad: string } | null;
}
export interface LpPos {
  lpTokenId: number;
  assetId: number;
  balance: string;
  supply: string;
  nativeAmount: string;
  assetAmount: string;
}
export interface PortfolioView {
  address: string;
  block?: { number: number };
  priceSource?: string;
  holdings: Holding[];
  lpPositions: LpPos[];
  valuation?: {
    netWorthWad?: string;
    grossAssetsWad?: string;
    debtWad?: string;
    unpriced?: string[];
    stale?: string[];
    complete?: boolean;
  };
  incomplete: string[];
}
export const asPortfolio = (j: Json): PortfolioView => ({
  address: String(j.address ?? ""),
  block: j.block as PortfolioView["block"],
  priceSource: j.priceSource as string | undefined,
  holdings: ((j.holdings as Holding[] | undefined) ?? []).map((h) => ({
    ...h,
    amount: String(h.amount),
  })),
  lpPositions: (j.lpPositions as LpPos[] | undefined) ?? [],
  valuation: j.valuation as PortfolioView["valuation"],
  incomplete: (j.incomplete as string[] | undefined) ?? [],
});

export const holdingLabel = (h: Pick<Holding, "id" | "kind">) => {
  if (h.id === "native:free") return "tPOT";
  if (h.id === "native:reserved") return "tPOT (reserved)";
  const lp = /^lp:(\d+):(native|asset)/.exec(h.id);
  if (lp) return `LP #${lp[1]} · ${lp[2] === "native" ? "tPOT side" : "asset side"}`;
  const a = /^asset:(\d+)$/.exec(h.id);
  return a ? `Asset ${a[1]}` : h.id;
};

/** Value of a holding in tPOT WAD (18 dp), exact: amount * priceWad / 10^decimals. Null when unpriced. */
export function valueWad(h: Holding): bigint | null {
  if (!h.price || !/^\d+$/.test(h.amount)) return null;
  return (BigInt(h.amount) * BigInt(h.price.priceWad)) / 10n ** BigInt(h.decimals);
}

/** Allocation by label in basis points of the priced total (unpriced holdings are excluded and flagged). */
export function allocation(hs: Holding[]): { label: string; bps: number }[] {
  const byLabel = new Map<string, bigint>();
  for (const h of hs) {
    const v = valueWad(h);
    if (v === null || v === 0n) continue;
    const label =
      h.kind === "lp" ? "Liquidity" : h.id.startsWith("native") ? "tPOT" : holdingLabel(h);
    byLabel.set(label, (byLabel.get(label) ?? 0n) + v);
  }
  const total = [...byLabel.values()].reduce((a, b) => a + b, 0n);
  if (total === 0n) return [];
  return [...byLabel.entries()]
    .sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0))
    .map(([label, v]) => ({ label, bps: Number((v * 10_000n) / total) }));
}
