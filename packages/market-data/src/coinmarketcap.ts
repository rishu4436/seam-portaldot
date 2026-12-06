/**
 * CoinMarketCap Pro API adapter (server-side only). Historical OHLCV requires a paid plan; a 403 is
 * surfaced as "unsupported" rather than retried or replaced with another source silently.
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

export interface CoinMarketCapOptions {
  apiKey: string;
  registry: AssetRegistry;
  fetch: FetchLike;
  baseUrl?: string;
  resilience?: Partial<ResilienceOptions>;
}

export const COINMARKETCAP = "coinmarketcap";

export class CoinMarketCapProvider implements MarketDataProvider {
  readonly id = COINMARKETCAP;
  readonly exec: ResilientExecutor;
  private readonly base: string;

  constructor(private readonly o: CoinMarketCapOptions) {
    if (!o.apiKey)
      throw new ProviderError("CoinMarketCap API key is not configured", COINMARKETCAP, "auth");
    this.base = o.baseUrl ?? "https://pro-api.coinmarketcap.com";
    this.exec = new ResilientExecutor({
      provider: COINMARKETCAP,
      cacheTtlMs: 60_000,
      rateLimit: { capacity: 30, refillPerSecond: 0.5 },
      timeoutMs: 8_000,
      maxRetries: 2,
      baseBackoffMs: 1_000,
      failureThreshold: 5,
      openMs: 60_000,
      ...o.resilience,
    });
  }

  private get headers() {
    return { "X-CMC_PRO_API_KEY": this.o.apiKey };
  }

  private idFor(asset: AssetRef): string {
    const id = this.o.registry.providerId(asset, COINMARKETCAP);
    if (!id || !/^\d+$/.test(id)) {
      throw new ProviderError(
        `${assetKey(asset)} has no verified CoinMarketCap id`,
        COINMARKETCAP,
        "not-mapped",
      );
    }
    return id;
  }

  async getPrices(assets: AssetRef[]): Promise<PriceQuote[]> {
    if (assets.length === 0) return [];
    const ids = [...new Set(assets.map((a) => this.idFor(a)))].sort(
      (a, b) => Number(a) - Number(b),
    );
    const path = `/v2/cryptocurrency/quotes/latest?id=${ids.join(",")}&convert=USD`;
    const body = await this.exec.run(path, (signal) =>
      getJson(this.o.fetch, COINMARKETCAP, this.base + path, this.headers, signal),
    );
    if (!isRecord(body) || !isRecord(body.data))
      throw new ProviderError("CoinMarketCap response has no data", COINMARKETCAP, "bad-response");
    const data = body.data;
    const fetchedAt = Date.now();
    const out: PriceQuote[] = [];
    for (const asset of assets) {
      let row = data[this.idFor(asset)];
      if (Array.isArray(row)) row = row[0];
      if (!isRecord(row) || !isRecord(row.quote) || !isRecord(row.quote.USD)) continue;
      const q = row.quote.USD;
      const price = finiteNumber(q.price);
      if (price === undefined) continue;
      const updated = typeof q.last_updated === "string" ? Date.parse(q.last_updated) : NaN;
      out.push({
        asset,
        priceUsdWad: numberToWad(price),
        marketCapUsd: finiteNumber(q.market_cap),
        volume24hUsd: finiteNumber(q.volume_24h),
        change24hPct: finiteNumber(q.percent_change_24h),
        attribution: {
          provider: COINMARKETCAP,
          providerUpdatedAt: Number.isNaN(updated) ? undefined : updated,
          fetchedAt,
          url: "https://coinmarketcap.com",
        },
      });
    }
    return out;
  }

  async getOhlcv(asset: AssetRef, interval: Interval, days: number): Promise<OhlcvSeries> {
    if (interval === "4h")
      throw new ProviderError(
        "CoinMarketCap OHLCV supports hourly or daily periods",
        COINMARKETCAP,
        "unsupported",
      );
    const id = this.idFor(asset);
    const period = interval === "1d" ? "daily" : "hourly";
    const count = interval === "1d" ? days : days * 24;
    const path = `/v2/cryptocurrency/ohlcv/historical?id=${id}&time_period=${period}&interval=${period}&count=${count}&convert=USD`;
    const body = await this.exec.run(path, (signal) =>
      getJson(this.o.fetch, COINMARKETCAP, this.base + path, this.headers, signal),
    );
    if (!isRecord(body) || !isRecord(body.data))
      throw new ProviderError("CoinMarketCap OHLCV has no data", COINMARKETCAP, "bad-response");
    let data: unknown = body.data;
    if (isRecord(data) && !Array.isArray(data.quotes) && isRecord(data[id])) data = data[id];
    if (!isRecord(data) || !Array.isArray(data.quotes))
      throw new ProviderError("CoinMarketCap OHLCV has no quotes", COINMARKETCAP, "bad-response");
    const candles: Candle[] = data.quotes.map((row: unknown) => {
      if (
        !isRecord(row) ||
        typeof row.time_open !== "string" ||
        !isRecord(row.quote) ||
        !isRecord(row.quote.USD)
      ) {
        throw new ProviderError(
          "CoinMarketCap OHLCV row is malformed",
          COINMARKETCAP,
          "bad-response",
        );
      }
      const u = row.quote.USD;
      const [o, h, l, c] = [u.open, u.high, u.low, u.close].map(finiteNumber);
      if (o === undefined || h === undefined || l === undefined || c === undefined) {
        throw new ProviderError(
          "CoinMarketCap OHLCV row has missing prices",
          COINMARKETCAP,
          "bad-response",
        );
      }
      return { t: Date.parse(row.time_open), o, h, l, c, v: finiteNumber(u.volume) };
    });
    return {
      asset,
      interval,
      candles,
      attribution: {
        provider: COINMARKETCAP,
        fetchedAt: Date.now(),
        url: "https://coinmarketcap.com",
      },
    };
  }
}
