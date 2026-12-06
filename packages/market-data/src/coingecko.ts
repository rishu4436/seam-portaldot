/**
 * CoinGecko adapter (server-side only). Uses the Pro API when a pro key is configured, the Demo API
 * with a demo key, and refuses to run keyless in production mode. Keys come from the caller (env),
 * are sent only as request headers and are never logged or included in errors.
 */
import { assetKey, type AssetRef, type AssetRegistry } from "./asset.js";
import { finiteNumber, getJson, isRecord } from "./http.js";
import { numberToWad } from "./number.js";
import { ResilientExecutor, type ResilienceOptions } from "./resilience.js";
import {
  ProviderError,
  type Candle,
  type FetchLike,
  type Interval,
  type MarketDataProvider,
  type OhlcvSeries,
  type PriceQuote,
} from "./types.js";

export interface CoinGeckoOptions {
  plan: "pro" | "demo";
  apiKey: string;
  registry: AssetRegistry;
  fetch: FetchLike;
  resilience?: Partial<ResilienceOptions>;
}

export const COINGECKO = "coingecko";
const INTERVAL_MS: Record<Interval, number> = {
  "1h": 3_600_000,
  "4h": 14_400_000,
  "1d": 86_400_000,
};

export class CoinGeckoProvider implements MarketDataProvider {
  readonly id = COINGECKO;
  readonly exec: ResilientExecutor;
  private readonly base: string;
  private readonly headers: Record<string, string>;

  constructor(private readonly o: CoinGeckoOptions) {
    if (!o.apiKey)
      throw new ProviderError("CoinGecko API key is not configured", COINGECKO, "auth");
    this.base =
      o.plan === "pro"
        ? "https://pro-api.coingecko.com/api/v3"
        : "https://api.coingecko.com/api/v3";
    this.headers =
      o.plan === "pro" ? { "x-cg-pro-api-key": o.apiKey } : { "x-cg-demo-api-key": o.apiKey };
    this.exec = new ResilientExecutor({
      provider: COINGECKO,
      cacheTtlMs: 30_000,
      rateLimit:
        o.plan === "pro"
          ? { capacity: 50, refillPerSecond: 8 }
          : { capacity: 10, refillPerSecond: 0.5 },
      timeoutMs: 8_000,
      maxRetries: 2,
      baseBackoffMs: 500,
      failureThreshold: 5,
      openMs: 60_000,
      ...o.resilience,
    });
  }

  private idFor(asset: AssetRef): string {
    const id = this.o.registry.providerId(asset, COINGECKO);
    if (!id)
      throw new ProviderError(
        `${assetKey(asset)} has no verified CoinGecko mapping`,
        COINGECKO,
        "not-mapped",
      );
    return id;
  }

  async getPrices(assets: AssetRef[]): Promise<PriceQuote[]> {
    if (assets.length === 0) return [];
    const ids = [...new Set(assets.map((a) => this.idFor(a)))].sort();
    const path = `/simple/price?ids=${ids.map(encodeURIComponent).join(",")}&vs_currencies=usd&include_market_cap=true&include_24hr_vol=true&include_24hr_change=true&include_last_updated_at=true&precision=full`;
    const body = await this.exec.run(path, (signal) =>
      getJson(this.o.fetch, COINGECKO, this.base + path, this.headers, signal),
    );
    if (!isRecord(body))
      throw new ProviderError(
        "CoinGecko price response is not an object",
        COINGECKO,
        "bad-response",
      );
    const fetchedAt = Date.now();
    const out: PriceQuote[] = [];
    for (const asset of assets) {
      const row = body[this.idFor(asset)];
      if (!isRecord(row)) continue; // missing is reported by absence, never as zero
      const usd = finiteNumber(row.usd);
      if (usd === undefined) continue;
      const updated = finiteNumber(row.last_updated_at);
      out.push({
        asset,
        priceUsdWad: numberToWad(usd),
        marketCapUsd: finiteNumber(row.usd_market_cap),
        volume24hUsd: finiteNumber(row.usd_24h_vol),
        change24hPct: finiteNumber(row.usd_24h_change),
        attribution: {
          provider: COINGECKO,
          providerUpdatedAt: updated === undefined ? undefined : updated * 1000,
          fetchedAt,
          url: "https://www.coingecko.com",
        },
      });
    }
    return out;
  }

  async getOhlcv(asset: AssetRef, interval: Interval, days: number): Promise<OhlcvSeries> {
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      throw new ProviderError(
        "days must be an integer between 1 and 365",
        COINGECKO,
        "unsupported",
      );
    }
    const id = this.idFor(asset);
    const path = `/coins/${encodeURIComponent(id)}/ohlc?vs_currency=usd&days=${days}`;
    const body = await this.exec.run(path, (signal) =>
      getJson(this.o.fetch, COINGECKO, this.base + path, this.headers, signal),
    );
    if (!Array.isArray(body))
      throw new ProviderError("CoinGecko OHLC response is not an array", COINGECKO, "bad-response");
    const candles: Candle[] = [];
    for (const row of body) {
      if (
        !Array.isArray(row) ||
        row.length < 5 ||
        !row.slice(0, 5).every((x) => typeof x === "number" && Number.isFinite(x))
      ) {
        throw new ProviderError("CoinGecko OHLC row is malformed", COINGECKO, "bad-response");
      }
      const [t, o, h, l, c] = row as number[];
      candles.push({ t, o, h, l, c }); // this endpoint has no volume; v stays undefined
    }
    // CoinGecko picks granularity from `days`; refuse to relabel it as a different interval.
    if (candles.length >= 2) {
      const step = candles[1].t - candles[0].t;
      if (step !== INTERVAL_MS[interval]) {
        throw new ProviderError(
          `CoinGecko returned ${step / 60_000}-minute candles for days=${days}; ${interval} was requested`,
          COINGECKO,
          "unsupported",
        );
      }
    }
    return {
      asset,
      interval,
      candles,
      attribution: { provider: COINGECKO, fetchedAt: Date.now(), url: "https://www.coingecko.com" },
    };
  }
}
