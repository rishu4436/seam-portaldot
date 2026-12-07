#!/usr/bin/env node
// Live check of the CoinGecko and CoinMarketCap integrations against the reviewed reference assets.
// Reads COINGECKO_API_KEY (+ COINGECKO_PLAN=demo|pro) and COINMARKETCAP_API_KEY from the environment.
// Never prints keys. Exits 3 (fail closed) when no key is configured.
import {
  AssetRegistry,
  PriceAggregator,
  REFERENCE_ASSETS,
  assetKey,
  providersFromEnv,
  registerDefaultMappings,
} from "@seam/market-data";

const registry = registerDefaultMappings(new AssetRegistry());
const { providers, missing } = providersFromEnv(process.env, registry, fetch);
if (!providers.length) {
  console.log(JSON.stringify({ ok: false, failClosed: true, missing }, null, 2));
  process.exit(3);
}
const assets = Object.values(REFERENCE_ASSETS);
const out = { at: new Date().toISOString(), missing, perProvider: {}, aggregated: [] };
for (const p of providers) {
  try {
    const quotes = await p.getPrices(assets);
    out.perProvider[p.id] = quotes.map((q) => ({
      asset: assetKey(q.asset),
      usd: Number(q.priceUsdWad) / 1e18,
      providerUpdatedAt: q.attribution.providerUpdatedAt,
    }));
  } catch (e) {
    out.perProvider[p.id] = { error: e.message, kind: e.kind };
  }
}
const agg = new PriceAggregator({
  providers,
  maxAgeMs: 5 * 60_000,
  maxDeviationBps: 200,
  crossCheck: true,
});
const res = await agg.prices(assets);
out.aggregated = assets.map((a) => {
  const p = res.get(assetKey(a));
  return {
    asset: assetKey(a),
    status: p.status,
    usd: p.quote ? Number(p.quote.priceUsdWad) / 1e18 : null,
    source: p.quote?.attribution.provider ?? null,
    deviationBps: p.deviationBps ?? null,
    warnings: p.warnings,
    errors: p.errors.map((e) => `${e.provider}:${e.kind}`),
  };
});
out.ok = out.aggregated.every((x) => x.status === "ok");
console.log(JSON.stringify(out, null, 2));
process.exit(out.ok ? 0 : 1);
