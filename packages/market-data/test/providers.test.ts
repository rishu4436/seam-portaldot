import { describe, expect, it } from "vitest";
import {
  AssetRegistry,
  CoinGeckoProvider,
  CoinMarketCapProvider,
  PriceAggregator,
  ProviderError,
  ResilientExecutor,
  assetKey,
  assetRef,
  providersFromEnv,
  type MarketDataProvider,
} from "../src/index.js";
import { fakeClock, scriptedFetch } from "./helpers.js";

const eth = assetRef("eip155:1", "slip44", "60");
const btc = assetRef("bip122:000000000019d6689c085ae165831e93", "slip44", "0");
const unmapped = assetRef("eip155:420420777", "native", "tpot");

function registry() {
  const r = new AssetRegistry();
  r.add({ asset: eth, provider: "coingecko", providerId: "ethereum", verifiedBy: "test" });
  r.add({ asset: btc, provider: "coingecko", providerId: "bitcoin", verifiedBy: "test" });
  r.add({ asset: eth, provider: "coinmarketcap", providerId: "1027", verifiedBy: "test" });
  r.add({ asset: btc, provider: "coinmarketcap", providerId: "1", verifiedBy: "test" });
  return r;
}

const fast = (clock = fakeClock()) => ({
  clock,
  maxRetries: 2,
  baseBackoffMs: 100,
  timeoutMs: 1000,
});

describe("CoinGeckoProvider", () => {
  it("sends the key only as a header, parses prices with attribution", async () => {
    const { fetchImpl, calls } = scriptedFetch([
      () => ({
        status: 200,
        body: {
          ethereum: {
            usd: 3000.5,
            usd_market_cap: 1e11,
            usd_24h_vol: 2e9,
            usd_24h_change: -1.2,
            last_updated_at: 1_800_000_000,
          },
          bitcoin: {},
        },
      }),
    ]);
    const p = new CoinGeckoProvider({
      plan: "pro",
      apiKey: "secret-key",
      registry: registry(),
      fetch: fetchImpl,
      resilience: fast(),
    });
    const q = await p.getPrices([eth, btc]);
    expect(
      calls[0].url.startsWith(
        "https://pro-api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum",
      ),
    ).toBe(true);
    expect(calls[0].url).not.toContain("secret-key");
    expect(calls[0].headers["x-cg-pro-api-key"]).toBe("secret-key");
    expect(q).toHaveLength(1); // bitcoin row had no price: absent, not zero
    expect(q[0].priceUsdWad).toBe(3000_500000000000000000n);
    expect(q[0].attribution.providerUpdatedAt).toBe(1_800_000_000_000);
  });
  it("uses the demo host and header for demo keys", async () => {
    const { fetchImpl, calls } = scriptedFetch([() => ({ status: 200, body: {} })]);
    await new CoinGeckoProvider({
      plan: "demo",
      apiKey: "k",
      registry: registry(),
      fetch: fetchImpl,
      resilience: fast(),
    }).getPrices([eth]);
    expect(calls[0].url.startsWith("https://api.coingecko.com/api/v3/")).toBe(true);
    expect(calls[0].headers["x-cg-demo-api-key"]).toBe("k");
  });
  it("refuses unmapped assets and missing keys", async () => {
    const { fetchImpl } = scriptedFetch([() => ({ status: 200, body: {} })]);
    const p = new CoinGeckoProvider({
      plan: "demo",
      apiKey: "k",
      registry: registry(),
      fetch: fetchImpl,
      resilience: fast(),
    });
    await expect(p.getPrices([unmapped])).rejects.toMatchObject({ kind: "not-mapped" });
    expect(
      () =>
        new CoinGeckoProvider({ plan: "demo", apiKey: "", registry: registry(), fetch: fetchImpl }),
    ).toThrow(/not configured/);
  });
  it("rejects OHLC granularity that does not match the requested interval", async () => {
    const day = 86_400_000;
    const rows = [0, 1, 2].map((i) => [i * 14_400_000, 1, 2, 0.5, 1.5]);
    const { fetchImpl } = scriptedFetch([
      () => ({ status: 200, body: rows }),
      () => ({ status: 200, body: [0, 1, 2].map((i) => [i * day, 1, 2, 0.5, 1.5]) }),
    ]);
    const p = new CoinGeckoProvider({
      plan: "demo",
      apiKey: "k",
      registry: registry(),
      fetch: fetchImpl,
      resilience: fast(),
    });
    await expect(p.getOhlcv(eth, "1d", 30)).rejects.toMatchObject({ kind: "unsupported" });
    const s = await p.getOhlcv(eth, "1d", 90);
    expect(s.candles).toHaveLength(3);
    expect(s.candles[0].v).toBeUndefined();
    await expect(p.getOhlcv(eth, "1d", 0)).rejects.toThrow(/days/);
  });
});

describe("CoinMarketCapProvider", () => {
  it("parses v2 quotes keyed by id", async () => {
    const { fetchImpl, calls } = scriptedFetch([
      () => ({
        status: 200,
        body: {
          data: {
            "1027": {
              quote: {
                USD: {
                  price: 2999.99,
                  volume_24h: 1,
                  market_cap: 2,
                  percent_change_24h: 0.5,
                  last_updated: "2027-01-15T08:00:00.000Z",
                },
              },
            },
          },
        },
      }),
    ]);
    const p = new CoinMarketCapProvider({
      apiKey: "cmc",
      registry: registry(),
      fetch: fetchImpl,
      resilience: fast(),
    });
    const [q] = await p.getPrices([eth]);
    expect(calls[0].headers["X-CMC_PRO_API_KEY"]).toBe("cmc");
    expect(calls[0].url).toContain("/v2/cryptocurrency/quotes/latest?id=1027&convert=USD");
    expect(q.priceUsdWad).toBe(2999_990000000000000000n);
    expect(q.attribution.providerUpdatedAt).toBe(Date.parse("2027-01-15T08:00:00.000Z"));
  });
  it("maps a plan restriction to unsupported without retrying", async () => {
    const { fetchImpl, calls } = scriptedFetch([
      () => ({ status: 403, body: { status: { error_code: 1006 } } }),
    ]);
    const p = new CoinMarketCapProvider({
      apiKey: "cmc",
      registry: registry(),
      fetch: fetchImpl,
      resilience: fast(),
    });
    await expect(p.getOhlcv(eth, "1d", 30)).rejects.toMatchObject({ kind: "unsupported" });
    expect(calls).toHaveLength(1);
    await expect(p.getOhlcv(eth, "4h", 30)).rejects.toMatchObject({ kind: "unsupported" });
  });
  it("parses historical OHLCV with volume", async () => {
    const quotes = [0, 1].map((i) => ({
      time_open: new Date(i * 86_400_000).toISOString(),
      quote: { USD: { open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 } },
    }));
    const { fetchImpl } = scriptedFetch([
      () => ({ status: 200, body: { data: { id: 1027, quotes } } }),
    ]);
    const s = await new CoinMarketCapProvider({
      apiKey: "cmc",
      registry: registry(),
      fetch: fetchImpl,
      resilience: fast(),
    }).getOhlcv(eth, "1d", 2);
    expect(s.candles[1]).toEqual({ t: 86_400_000, o: 1, h: 2, l: 0.5, c: 1.5, v: 10 });
  });
});

describe("ResilientExecutor", () => {
  const opts = (clock: ReturnType<typeof fakeClock>) => ({
    provider: "p",
    cacheTtlMs: 1000,
    rateLimit: { capacity: 2, refillPerSecond: 1 },
    timeoutMs: 50,
    maxRetries: 2,
    baseBackoffMs: 100,
    failureThreshold: 2,
    openMs: 5000,
    clock,
  });

  it("caches and deduplicates concurrent requests", async () => {
    const clock = fakeClock();
    const ex = new ResilientExecutor(opts(clock));
    let n = 0;
    const fn = async () => ++n;
    const [a, b] = await Promise.all([ex.run("k", fn), ex.run("k", fn)]);
    expect([a, b, n]).toEqual([1, 1, 1]);
    expect(await ex.run("k", fn)).toBe(1);
    expect(ex.health().cacheHits).toBe(1);
    clock.t += 1001;
    expect(await ex.run("k", fn)).toBe(2);
  });

  it("retries retryable errors with exponential backoff", async () => {
    const clock = fakeClock();
    const ex = new ResilientExecutor({
      ...opts(clock),
      rateLimit: { capacity: 10, refillPerSecond: 10 },
    });
    let n = 0;
    const v = await ex.run("k", async () => {
      n += 1;
      if (n < 3) throw new ProviderError("busy", "p", "rate-limit", 429);
      return "ok";
    });
    expect(v).toBe("ok");
    expect(clock.slept).toEqual([100, 200]);
  });

  it("does not retry auth errors and does not trip the breaker for them", async () => {
    const clock = fakeClock();
    const ex = new ResilientExecutor(opts(clock));
    for (let i = 0; i < 3; i += 1) {
      await expect(
        ex.run(`k${i}`, async () => {
          throw new ProviderError("bad key", "p", "auth", 401);
        }),
      ).rejects.toMatchObject({ kind: "auth" });
      clock.t += 2000;
    }
    expect(ex.circuitState()).toBe("closed");
  });

  it("opens the circuit after repeated failures and probes once when half-open", async () => {
    const clock = fakeClock();
    const ex = new ResilientExecutor({
      ...opts(clock),
      maxRetries: 0,
      rateLimit: { capacity: 10, refillPerSecond: 10 },
    });
    const fail = async () => {
      throw new ProviderError("down", "p", "unavailable", 503);
    };
    await expect(ex.run("a", fail)).rejects.toThrow();
    await expect(ex.run("b", fail)).rejects.toThrow();
    expect(ex.circuitState()).toBe("open");
    await expect(ex.run("c", async () => 1)).rejects.toMatchObject({ kind: "circuit-open" });
    clock.t += 5000;
    expect(ex.circuitState()).toBe("half-open");
    expect(await ex.run("d", async () => 42)).toBe(42);
    expect(ex.circuitState()).toBe("closed");
  });

  it("times out slow calls", async () => {
    const ex = new ResilientExecutor({ ...opts(fakeClock()), maxRetries: 0 });
    await expect(
      ex.run("slow", () => new Promise((r) => setTimeout(() => r(1), 500))),
    ).rejects.toMatchObject({ kind: "timeout" });
  });

  it("rate limits with a token bucket", async () => {
    const clock = fakeClock();
    const ex = new ResilientExecutor(opts(clock));
    for (let i = 0; i < 3; i += 1) await ex.run(`r${i}`, async () => i);
    expect(clock.slept).toEqual([1000]);
  });
});

describe("PriceAggregator", () => {
  const quote = (provider: string, price: bigint, updatedAt: number) => ({
    asset: eth,
    priceUsdWad: price,
    attribution: { provider, providerUpdatedAt: updatedAt, fetchedAt: updatedAt },
  });
  const fixed = (id: string, impl: MarketDataProvider["getPrices"]): MarketDataProvider => ({
    id,
    getPrices: impl,
    getOhlcv: async () => {
      throw new Error("n/a");
    },
  });
  const now = 1_800_000_000_000;

  it("falls back when the primary fails and records the error", async () => {
    const agg = new PriceAggregator({
      providers: [
        fixed("a", async () => {
          throw new ProviderError("down", "a", "unavailable");
        }),
        fixed("b", async () => [quote("b", 100n, now)]),
      ],
      maxAgeMs: 60_000,
      maxDeviationBps: 100,
      now: () => now,
    });
    const r = (await agg.prices([eth])).get(assetKey(eth))!;
    expect(r.status).toBe("ok");
    expect(r.quote!.attribution.provider).toBe("b");
    expect(r.errors[0]).toMatchObject({ provider: "a", kind: "unavailable" });
  });
  it("marks stale and unavailable prices and detects provider disagreement", async () => {
    const agg = new PriceAggregator({
      providers: [
        fixed("a", async () => [quote("a", 100n, now - 120_000)]),
        fixed("b", async () => [quote("b", 110n, now)]),
      ],
      maxAgeMs: 60_000,
      maxDeviationBps: 500,
      crossCheck: true,
      now: () => now,
    });
    const res = await agg.prices([eth, btc]);
    const r = res.get(assetKey(eth))!;
    expect(r.status).toBe("stale");
    expect(r.deviationBps).toBe(1000);
    expect(r.warnings.some((w) => w.includes("disagree"))).toBe(true);
    expect(res.get(assetKey(btc))!.status).toBe("unavailable");
    expect(res.get(assetKey(btc))!.quote).toBeNull();
  });
});

describe("providersFromEnv", () => {
  it("reports missing keys by name only", () => {
    const { providers, missing } = providersFromEnv({}, registry(), scriptedFetch([]).fetchImpl);
    expect(providers).toHaveLength(0);
    expect(missing).toEqual(["COINGECKO_API_KEY", "COINMARKETCAP_API_KEY"]);
    expect(
      providersFromEnv(
        { COINGECKO_API_KEY: "x", COINGECKO_PLAN: "pro" },
        registry(),
        scriptedFetch([]).fetchImpl,
      ).providers[0].id,
    ).toBe("coingecko");
  });
});
