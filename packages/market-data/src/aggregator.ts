/**
 * Multi-provider price service: ordered fallback, staleness checks and cross-provider deviation
 * detection. Every returned price carries the provider that produced it.
 */
import { assetKey, type AssetRef } from "./asset.js";
import { ProviderError, type MarketDataProvider, type PriceQuote } from "./types.js";

export interface AggregatedPrice {
  quote: PriceQuote | null;
  status: "ok" | "stale" | "unavailable";
  /** Max relative deviation between providers that answered, in bps (when >1 answered). */
  deviationBps?: number;
  warnings: string[];
  errors: { provider: string; kind: string; message: string }[];
}

export interface AggregatorOptions {
  providers: MarketDataProvider[];
  maxAgeMs: number;
  /** Warn when providers disagree by more than this many bps. */
  maxDeviationBps: number;
  /** Query every provider (for deviation checks) instead of stopping at the first answer. */
  crossCheck?: boolean;
  now?: () => number;
}

export class PriceAggregator {
  constructor(private readonly o: AggregatorOptions) {
    if (o.providers.length === 0) throw new Error("at least one provider is required");
  }

  async prices(assets: AssetRef[]): Promise<Map<string, AggregatedPrice>> {
    const now = this.o.now ?? Date.now;
    const answers = new Map<string, PriceQuote[]>();
    const errors: AggregatedPrice["errors"] = [];
    let remaining = assets;
    for (const provider of this.o.providers) {
      if (remaining.length === 0) break;
      // A provider may not map every asset; query those it can and record the rest.
      try {
        const quotes = await provider.getPrices(remaining).catch(async (e) => {
          if (e instanceof ProviderError && e.kind === "not-mapped") {
            const ok: PriceQuote[] = [];
            for (const a of remaining) {
              try {
                ok.push(...(await provider.getPrices([a])));
              } catch (inner) {
                if (!(inner instanceof ProviderError && inner.kind === "not-mapped")) throw inner;
              }
            }
            return ok;
          }
          throw e;
        });
        for (const q of quotes) {
          const k = assetKey(q.asset);
          answers.set(k, [...(answers.get(k) ?? []), q]);
        }
      } catch (e) {
        const err =
          e instanceof ProviderError ? e : new ProviderError(String(e), provider.id, "unavailable");
        errors.push({ provider: provider.id, kind: err.kind, message: err.message });
      }
      if (!this.o.crossCheck) remaining = remaining.filter((a) => !answers.has(assetKey(a)));
    }
    const out = new Map<string, AggregatedPrice>();
    for (const a of assets) {
      const k = assetKey(a);
      const qs = answers.get(k) ?? [];
      const warnings: string[] = [];
      if (qs.length === 0) {
        out.set(k, { quote: null, status: "unavailable", warnings, errors });
        continue;
      }
      const primary = qs[0];
      const ts = primary.attribution.providerUpdatedAt ?? primary.attribution.fetchedAt;
      const stale = now() - ts > this.o.maxAgeMs;
      if (stale)
        warnings.push(`${primary.attribution.provider} price is older than ${this.o.maxAgeMs} ms`);
      let deviationBps: number | undefined;
      if (qs.length > 1) {
        const prices = qs.map((q) => q.priceUsdWad);
        const max = prices.reduce((x, y) => (y > x ? y : x));
        const min = prices.reduce((x, y) => (y < x ? y : x));
        deviationBps = min === 0n ? Infinity : Number(((max - min) * 10_000n) / min);
        if (deviationBps > this.o.maxDeviationBps)
          warnings.push(`providers disagree by ${deviationBps} bps`);
      }
      out.set(k, {
        quote: primary,
        status: stale ? "stale" : "ok",
        deviationBps,
        warnings,
        errors,
      });
    }
    return out;
  }
}
