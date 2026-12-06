/**
 * Build providers from server-side environment variables. Returns the providers that are
 * configured and a list of what is missing; never throws on missing keys and never echoes values.
 */
import type { AssetRegistry } from "./asset.js";
import { CoinGeckoProvider } from "./coingecko.js";
import { CoinMarketCapProvider } from "./coinmarketcap.js";
import type { FetchLike, MarketDataProvider } from "./types.js";

export interface ProviderEnv {
  COINGECKO_API_KEY?: string;
  COINGECKO_PLAN?: string;
  COINMARKETCAP_API_KEY?: string;
}

export function providersFromEnv(env: ProviderEnv, registry: AssetRegistry, fetchImpl: FetchLike) {
  const providers: MarketDataProvider[] = [];
  const missing: string[] = [];
  if (env.COINGECKO_API_KEY) {
    const plan = env.COINGECKO_PLAN === "pro" ? "pro" : "demo";
    providers.push(
      new CoinGeckoProvider({ plan, apiKey: env.COINGECKO_API_KEY, registry, fetch: fetchImpl }),
    );
  } else missing.push("COINGECKO_API_KEY");
  if (env.COINMARKETCAP_API_KEY) {
    providers.push(
      new CoinMarketCapProvider({ apiKey: env.COINMARKETCAP_API_KEY, registry, fetch: fetchImpl }),
    );
  } else missing.push("COINMARKETCAP_API_KEY");
  return { providers, missing };
}
