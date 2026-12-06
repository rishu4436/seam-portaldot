import type { AggregatedPrice } from "@seam/market-data";
import { formatWad } from "@seam/finance";
export {
  PriceAggregator,
  parseAssetKey,
  assetKey,
  type MarketDataProvider,
} from "@seam/market-data";

export function formatPrice(key: string, p: AggregatedPrice) {
  return {
    asset: key,
    status: p.status,
    priceUsd: p.quote ? formatWad(p.quote.priceUsdWad, 10) : null,
    marketCapUsd: p.quote?.marketCapUsd ?? null,
    change24hPct: p.quote?.change24hPct ?? null,
    attribution: p.quote?.attribution ?? null,
    deviationBps: p.deviationBps ?? null,
    warnings: p.warnings,
    providerErrors: p.errors.map((e) => ({ provider: e.provider, kind: e.kind })),
  };
}
