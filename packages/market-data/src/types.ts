import type { AssetRef } from "./asset.js";

export interface Attribution {
  provider: string;
  /** Unix ms when the provider says the value was last updated (if supplied). */
  providerUpdatedAt?: number;
  /** Unix ms when SEAM fetched it. */
  fetchedAt: number;
  url?: string;
}

export interface PriceQuote {
  asset: AssetRef;
  /** USD price as WAD fixed point. Market data, not a settlement price. */
  priceUsdWad: bigint;
  marketCapUsd?: number;
  volume24hUsd?: number;
  change24hPct?: number;
  attribution: Attribution;
}

export interface Candle {
  /** Open time, unix ms. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** Volume when the provider supplies it; undefined, not 0, when unknown. */
  v?: number;
}

export type Interval = "1h" | "4h" | "1d";

export interface OhlcvSeries {
  asset: AssetRef;
  interval: Interval;
  candles: Candle[];
  attribution: Attribution;
}

export interface ProviderHealth {
  provider: string;
  ok: boolean;
  circuit: "closed" | "open" | "half-open";
  consecutiveFailures: number;
  lastError?: string;
  lastSuccessAt?: number;
  requests: number;
  cacheHits: number;
}

export interface MarketDataProvider {
  readonly id: string;
  getPrices(assets: AssetRef[]): Promise<PriceQuote[]>;
  getOhlcv(asset: AssetRef, interval: Interval, days: number): Promise<OhlcvSeries>;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly provider: string,
    readonly kind:
      | "auth"
      | "rate-limit"
      | "unavailable"
      | "bad-response"
      | "unsupported"
      | "timeout"
      | "circuit-open"
      | "not-mapped",
    readonly status?: number,
  ) {
    super(message);
    this.name = "ProviderError";
  }

  get retryable(): boolean {
    return this.kind === "rate-limit" || this.kind === "unavailable" || this.kind === "timeout";
  }
}

export type FetchLike = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{
  status: number;
  ok: boolean;
  json(): Promise<unknown>;
  headers?: { get(name: string): string | null };
}>;
