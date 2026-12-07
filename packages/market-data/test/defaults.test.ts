import { describe, expect, it } from "vitest";
import {
  AssetRegistry,
  COINGECKO,
  COINMARKETCAP,
  CoinGeckoProvider,
  CoinMarketCapProvider,
  DEFAULT_MAPPINGS,
  PriceAggregator,
  REFERENCE_ASSETS,
  assetKey,
  providersFromEnv,
  registerDefaultMappings,
  type FetchLike,
} from "../src/index.js";

describe("reviewed default mappings", () => {
  it("maps each reference asset once per provider; no Portaldot ticker guesses", () => {
    const r = registerDefaultMappings(new AssetRegistry());
    for (const a of Object.values(REFERENCE_ASSETS)) {
      expect(r.providerId(a, COINGECKO)).toBeTruthy();
      expect(r.providerId(a, COINMARKETCAP)).toBeTruthy();
    }
    expect(DEFAULT_MAPPINGS.every((m) => m.verifiedBy.length > 10)).toBe(true);
    expect(DEFAULT_MAPPINGS.some((m) => /portaldot|420420777/i.test(assetKey(m.asset)))).toBe(
      false,
    );
    expect(() => registerDefaultMappings(r)).not.toThrow();
  });

  it("fails closed with no keys and names exactly the missing variables", () => {
    const { providers, missing } = providersFromEnv({}, new AssetRegistry(), (() => {
      throw new Error("no network");
    }) as unknown as FetchLike);
    expect(providers).toEqual([]);
    expect(missing).toEqual(["COINGECKO_API_KEY", "COINMARKETCAP_API_KEY"]);
  });

  it("end to end with both providers (recorded responses): cross-checked price with attribution and deviation", async () => {
    const registry = registerDefaultMappings(new AssetRegistry());
    const seen: string[] = [];
    const fetchImpl = (async (url: string, init?: { headers?: Record<string, string> }) => {
      seen.push(
        `${new URL(url).host}${new URL(url).pathname}|${Object.keys(init?.headers ?? {})
          .sort()
          .join(",")}`,
      );
      const body = url.includes("coingecko")
        ? {
            ethereum: {
              usd: 3000,
              usd_market_cap: 1,
              usd_24h_change: 1.5,
              last_updated_at: Math.floor(Date.now() / 1000),
            },
          }
        : {
            data: {
              "1027": {
                id: 1027,
                quote: {
                  USD: {
                    price: 3030,
                    market_cap: 1,
                    percent_change_24h: 1,
                    last_updated: new Date().toISOString(),
                  },
                },
              },
            },
          };
      return {
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body),
        headers: new Headers(),
      };
    }) as unknown as FetchLike;
    const cg = new CoinGeckoProvider({ plan: "demo", apiKey: "k1", registry, fetch: fetchImpl });
    const cmc = new CoinMarketCapProvider({ apiKey: "k2", registry, fetch: fetchImpl });
    const agg = new PriceAggregator({
      providers: [cg, cmc],
      maxAgeMs: 300_000,
      maxDeviationBps: 50,
      crossCheck: true,
    });
    const p = (await agg.prices([REFERENCE_ASSETS.ETH])).get(assetKey(REFERENCE_ASSETS.ETH))!;
    expect(p.status).toBe("ok");
    expect(p.quote!.attribution.provider).toBe(COINGECKO);
    expect(p.deviationBps).toBeGreaterThan(50);
    expect(p.warnings.join(" ")).toMatch(/deviat|disagree/i);
    expect(
      seen.some((s) => s.startsWith("api.coingecko.com") && s.endsWith("x-cg-demo-api-key")),
    ).toBe(true);
    expect(
      seen.some(
        (s) => s.startsWith("pro-api.coinmarketcap.com") && s.includes("X-CMC_PRO_API_KEY"),
      ),
    ).toBe(true);
  });
});
