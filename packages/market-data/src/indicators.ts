/**
 * Deterministic technical indicators. Each result names its timeframe, source, method and
 * freshness, and refuses to compute from insufficient, unordered, gapped or stale data.
 */
import type { Candle, Interval, OhlcvSeries } from "./types.js";

export class IndicatorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IndicatorError";
  }
}

export interface IndicatorMeta {
  indicator: string;
  params: Record<string, number>;
  interval: Interval;
  source: string;
  method: string;
  lastCandleAt: number;
  limitations: string[];
}

export interface IndicatorResult<T> {
  meta: IndicatorMeta;
  /** One value per input candle; null where the lookback is not yet satisfied. */
  values: (T | null)[];
  latest: T | null;
}

const INTERVAL_MS: Record<Interval, number> = {
  "1h": 3_600_000,
  "4h": 14_400_000,
  "1d": 86_400_000,
};

export interface SeriesCheckOptions {
  now: number;
  /** Candles older than this many intervals at the tail are stale. Default 2. */
  maxLagIntervals?: number;
  /** Allow this many missing candles in total. Default 0. */
  maxGaps?: number;
}

export function checkSeries(series: OhlcvSeries, minLength: number, o: SeriesCheckOptions): void {
  const c = series.candles;
  if (c.length < minLength)
    throw new IndicatorError(`need at least ${minLength} candles, have ${c.length}`);
  const step = INTERVAL_MS[series.interval];
  let gaps = 0;
  for (let i = 0; i < c.length; i += 1) {
    const k = c[i];
    if (
      ![k.o, k.h, k.l, k.c].every(Number.isFinite) ||
      k.h < k.l ||
      k.h < Math.max(k.o, k.c) ||
      k.l > Math.min(k.o, k.c)
    ) {
      throw new IndicatorError(`candle ${i} is inconsistent`);
    }
    if (i > 0) {
      const d = k.t - c[i - 1].t;
      if (d <= 0) throw new IndicatorError("candles are not strictly ascending");
      if (d % step !== 0) throw new IndicatorError("candle spacing does not match the interval");
      gaps += d / step - 1;
    }
  }
  if (gaps > (o.maxGaps ?? 0)) throw new IndicatorError(`series has ${gaps} missing candles`);
  const lag = o.now - c[c.length - 1].t;
  if (lag > step * (1 + (o.maxLagIntervals ?? 2))) throw new IndicatorError("series is stale");
}

function meta(
  series: OhlcvSeries,
  indicator: string,
  params: Record<string, number>,
  method: string,
  limitations: string[] = [],
): IndicatorMeta {
  return {
    indicator,
    params,
    interval: series.interval,
    source: series.attribution.provider,
    method,
    lastCandleAt: series.candles[series.candles.length - 1].t,
    limitations,
  };
}

function result<T>(m: IndicatorMeta, values: (T | null)[]): IndicatorResult<T> {
  return { meta: m, values, latest: values.length ? values[values.length - 1] : null };
}

export function smaValues(xs: number[], period: number): (number | null)[] {
  const out: (number | null)[] = [];
  let sum = 0;
  for (let i = 0; i < xs.length; i += 1) {
    sum += xs[i];
    if (i >= period) sum -= xs[i - period];
    out.push(i >= period - 1 ? sum / period : null);
  }
  return out;
}

export function emaValues(xs: number[], period: number): (number | null)[] {
  const k = 2 / (period + 1);
  const out: (number | null)[] = [];
  let prev: number | null = null;
  for (let i = 0; i < xs.length; i += 1) {
    if (i < period - 1) {
      out.push(null);
    } else if (prev === null) {
      prev = xs.slice(0, period).reduce((a, b) => a + b, 0) / period; // seeded with SMA
      out.push(prev);
    } else {
      prev = xs[i] * k + prev * (1 - k);
      out.push(prev);
    }
  }
  return out;
}

const closes = (c: Candle[]) => c.map((k) => k.c);

export function sma(
  series: OhlcvSeries,
  period: number,
  o: SeriesCheckOptions,
): IndicatorResult<number> {
  checkSeries(series, period, o);
  return result(
    meta(series, "SMA", { period }, "arithmetic mean of closes"),
    smaValues(closes(series.candles), period),
  );
}

export function ema(
  series: OhlcvSeries,
  period: number,
  o: SeriesCheckOptions,
): IndicatorResult<number> {
  checkSeries(series, period * 2, o);
  return result(
    meta(series, "EMA", { period }, "exponential mean of closes, SMA seed, k=2/(n+1)"),
    emaValues(closes(series.candles), period),
  );
}

/** Wilder's RSI. */
export function rsi(
  series: OhlcvSeries,
  period: number,
  o: SeriesCheckOptions,
): IndicatorResult<number> {
  checkSeries(series, period + 1, o);
  const c = closes(series.candles);
  const out: (number | null)[] = [null];
  let gain = 0;
  let loss = 0;
  for (let i = 1; i < c.length; i += 1) {
    const d = c[i] - c[i - 1];
    const g = Math.max(d, 0);
    const l = Math.max(-d, 0);
    if (i <= period) {
      gain += g;
      loss += l;
      if (i < period) {
        out.push(null);
        continue;
      }
      gain /= period;
      loss /= period;
    } else {
      gain = (gain * (period - 1) + g) / period;
      loss = (loss * (period - 1) + l) / period;
    }
    out.push(loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss));
  }
  return result(meta(series, "RSI", { period }, "Wilder smoothing"), out);
}

export interface MacdPoint {
  macd: number;
  signal: number;
  histogram: number;
}

export function macd(
  series: OhlcvSeries,
  fast: number,
  slow: number,
  signalPeriod: number,
  o: SeriesCheckOptions,
): IndicatorResult<MacdPoint> {
  if (fast >= slow) throw new IndicatorError("fast period must be shorter than slow period");
  checkSeries(series, slow + signalPeriod, o);
  const c = closes(series.candles);
  const f = emaValues(c, fast);
  const s = emaValues(c, slow);
  const line = c.map((_, i) =>
    f[i] === null || s[i] === null ? null : (f[i] as number) - (s[i] as number),
  );
  const firstIdx = line.findIndex((x) => x !== null);
  const sig = emaValues(line.slice(firstIdx) as number[], signalPeriod);
  const out: (MacdPoint | null)[] = line.map((m, i) => {
    const sv = i >= firstIdx ? sig[i - firstIdx] : null;
    return m === null || sv === null ? null : { macd: m, signal: sv, histogram: m - sv };
  });
  return result(
    meta(series, "MACD", { fast, slow, signal: signalPeriod }, "EMA(fast)-EMA(slow), EMA signal"),
    out,
  );
}

export interface BollingerPoint {
  middle: number;
  upper: number;
  lower: number;
}

export function bollinger(
  series: OhlcvSeries,
  period: number,
  mult: number,
  o: SeriesCheckOptions,
): IndicatorResult<BollingerPoint> {
  checkSeries(series, period, o);
  const c = closes(series.candles);
  const mid = smaValues(c, period);
  const out = c.map((_, i) => {
    const m = mid[i];
    if (m === null) return null;
    const window = c.slice(i - period + 1, i + 1);
    const sd = Math.sqrt(window.reduce((a, x) => a + (x - m) ** 2, 0) / period);
    return { middle: m, upper: m + mult * sd, lower: m - mult * sd };
  });
  return result(meta(series, "Bollinger", { period, mult }, "SMA ± k·population stdev"), out);
}

/** Average True Range with Wilder smoothing. */
export function atr(
  series: OhlcvSeries,
  period: number,
  o: SeriesCheckOptions,
): IndicatorResult<number> {
  checkSeries(series, period + 1, o);
  const k = series.candles;
  const tr = k.map((x, i) =>
    i === 0
      ? x.h - x.l
      : Math.max(x.h - x.l, Math.abs(x.h - k[i - 1].c), Math.abs(x.l - k[i - 1].c)),
  );
  const out: (number | null)[] = [];
  let prev: number | null = null;
  for (let i = 0; i < tr.length; i += 1) {
    if (i < period) {
      out.push(null);
      continue;
    }
    prev =
      prev === null
        ? tr.slice(1, period + 1).reduce((a, b) => a + b, 0) / period
        : (prev * (period - 1) + tr[i]) / period;
    out.push(prev);
  }
  return result(meta(series, "ATR", { period }, "Wilder smoothing of true range"), out);
}

/** Session VWAP over the whole series. Refuses when any candle lacks volume or volume is zero. */
export function vwap(series: OhlcvSeries, o: SeriesCheckOptions): IndicatorResult<number> {
  checkSeries(series, 1, o);
  if (series.candles.some((k) => k.v === undefined))
    throw new IndicatorError("VWAP needs volume; this source has none");
  let pv = 0;
  let vol = 0;
  const out = series.candles.map((k) => {
    pv += ((k.h + k.l + k.c) / 3) * (k.v as number);
    vol += k.v as number;
    return vol === 0 ? null : pv / vol;
  });
  if (vol === 0) throw new IndicatorError("VWAP is meaningless with zero volume");
  return result(
    meta(series, "VWAP", {}, "typical price weighted by volume, cumulative", [
      "cumulative over the supplied window, not an exchange session",
    ]),
    out,
  );
}

export interface RiskStats {
  maxDrawdown: number;
  /** Annualized stdev of log returns. */
  annualizedVolatility: number;
  periods: number;
}

export function riskStats(series: OhlcvSeries, o: SeriesCheckOptions): RiskStats {
  checkSeries(series, 3, o);
  const c = closes(series.candles);
  let peak = c[0];
  let mdd = 0;
  for (const x of c) {
    peak = Math.max(peak, x);
    mdd = Math.max(mdd, (peak - x) / peak);
  }
  const rets = c.slice(1).map((x, i) => Math.log(x / c[i]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1);
  const perYear = (365 * 86_400_000) / INTERVAL_MS[series.interval];
  return {
    maxDrawdown: mdd,
    annualizedVolatility: Math.sqrt(variance * perYear),
    periods: rets.length,
  };
}
