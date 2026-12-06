import { describe, expect, it } from "vitest";
import {
  assetRef,
  atr,
  bollinger,
  ema,
  macd,
  riskStats,
  rsi,
  sma,
  vwap,
  type OhlcvSeries,
} from "../src/index.js";

const day = 86_400_000;
const asset = assetRef("eip155:1", "slip44", "60");
function series(closes: number[], withVolume = true): OhlcvSeries {
  return {
    asset,
    interval: "1d",
    candles: closes.map((c, i) => ({
      t: i * day,
      o: c,
      h: c + 1,
      l: c - 1,
      c,
      v: withVolume ? 10 : undefined,
    })),
    attribution: { provider: "test", fetchedAt: 0 },
  };
}
const nowFor = (s: OhlcvSeries) => ({ now: s.candles[s.candles.length - 1].t + day });

describe("indicators", () => {
  it("SMA and EMA", () => {
    const s = series([1, 2, 3, 4, 5, 6]);
    expect(sma(s, 3, nowFor(s)).values).toEqual([null, null, 2, 3, 4, 5]);
    const e = ema(s, 3, nowFor(s));
    expect(e.values.slice(0, 3)).toEqual([null, null, 2]);
    expect(e.latest).toBeCloseTo(5, 10);
    expect(e.meta).toMatchObject({ indicator: "EMA", source: "test", interval: "1d" });
  });
  it("RSI is 100 for monotonic gains and matches a known Wilder value", () => {
    const up = series(Array.from({ length: 20 }, (_, i) => 10 + i));
    expect(rsi(up, 14, nowFor(up)).latest).toBe(100);
    // Classic Wilder example closes; textbook 70.53 uses rounded averages, the exact value is 70.464
    const closes = [
      44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.1, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61,
      46.28, 46.28,
    ];
    const s = series(closes);
    expect(rsi(s, 14, nowFor(s)).latest!).toBeCloseTo(70.464, 3);
  });
  it("MACD, Bollinger, ATR, VWAP produce consistent shapes", () => {
    const closes = Array.from({ length: 60 }, (_, i) => 100 + 10 * Math.sin(i / 5));
    const s = series(closes);
    const m = macd(s, 12, 26, 9, nowFor(s));
    expect(m.values.findIndex((x) => x !== null)).toBe(33);
    expect(m.latest!.histogram).toBeCloseTo(m.latest!.macd - m.latest!.signal, 12);
    const b = bollinger(s, 20, 2, nowFor(s));
    expect(b.latest!.upper > b.latest!.middle && b.latest!.middle > b.latest!.lower).toBe(true);
    expect(atr(s, 14, nowFor(s)).latest!).toBeGreaterThan(2);
    expect(vwap(s, nowFor(s)).latest!).toBeGreaterThan(90);
  });
  it("refuses insufficient, stale, gapped, unordered or volumeless data", () => {
    const s = series([1, 2, 3]);
    expect(() => sma(s, 5, nowFor(s))).toThrow(/at least 5/);
    expect(() => sma(s, 2, { now: s.candles[2].t + 10 * day })).toThrow(/stale/);
    const gapped = series([1, 2, 3]);
    gapped.candles[2].t += day;
    expect(() => sma(gapped, 2, nowFor(gapped))).toThrow(/missing/);
    const unordered = series([1, 2, 3]);
    unordered.candles.reverse();
    expect(() => sma(unordered, 2, { now: 3 * day })).toThrow(/ascending/);
    const nov = series([1, 2, 3], false);
    expect(() => vwap(nov, nowFor(nov))).toThrow(/volume/);
    const bad = series([1, 2, 3]);
    bad.candles[1].h = 0;
    expect(() => sma(bad, 2, nowFor(bad))).toThrow(/inconsistent/);
    expect(() => macd(series(Array(60).fill(1)), 26, 12, 9, { now: 60 * day })).toThrow(/fast/);
  });
  it("risk statistics", () => {
    const s = series([100, 120, 90, 110]);
    const r = riskStats(s, nowFor(s));
    expect(r.maxDrawdown).toBeCloseTo(0.25, 10);
    expect(r.periods).toBe(3);
    expect(r.annualizedVolatility).toBeGreaterThan(0);
  });
});
