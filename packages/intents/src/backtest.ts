/**
 * Deterministic backtester. Signals are computed from candles up to and including bar i and
 * executed at bar i+1's open (no look-ahead). Fees and slippage are charged on every fill.
 * Results are labeled "backtest" and must never be merged with paper or live performance.
 */

export interface Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export type Signal =
  | { kind: "buy"; quoteAmount: number }
  | { kind: "sell"; fraction: number }
  | { kind: "rebalance"; targetBaseWeight: number }
  | null;

/** Strategy sees only `history` (bars 0..i) and the current portfolio. */
export type StrategyFn = (
  history: readonly Bar[],
  state: { quote: number; base: number },
) => Signal;

export interface BacktestConfig {
  initialQuote: number;
  feeBps: number;
  slippageBps: number;
  /** Bars between signal and fill; at least 1 (next-bar open). */
  delayBars?: number;
}

export interface Fill {
  barIndex: number;
  t: number;
  side: "buy" | "sell";
  price: number;
  base: number;
  quote: number;
  fee: number;
}

export interface BacktestResult {
  label: "backtest";
  fills: Fill[];
  equity: number[];
  finalEquity: number;
  totalReturn: number;
  benchmarkReturn: number;
  maxDrawdown: number;
  annualizedVolatility: number | null;
  turnover: number;
  feesPaid: number;
  assumptions: string[];
  warnings: string[];
}

export function backtest(
  bars: readonly Bar[],
  strategy: StrategyFn,
  cfg: BacktestConfig,
  barsPerYear: number,
): BacktestResult {
  const delay = cfg.delayBars ?? 1;
  if (delay < 1) throw new Error("delayBars must be at least 1 to prevent look-ahead");
  if (bars.length < delay + 2) throw new Error("not enough bars to backtest");
  for (let i = 1; i < bars.length; i += 1)
    if (bars[i].t <= bars[i - 1].t) throw new Error("bars must be strictly ascending");
  const warnings: string[] = [];
  let quote = cfg.initialQuote;
  let base = 0;
  let feesPaid = 0;
  let traded = 0;
  const fills: Fill[] = [];
  const pending: { at: number; signal: NonNullable<Signal> }[] = [];
  const equity: number[] = [];
  const costMult = (side: "buy" | "sell") =>
    side === "buy" ? 1 + cfg.slippageBps / 10_000 : 1 - cfg.slippageBps / 10_000;

  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i];
    // 1) Execute signals scheduled for this bar at its open.
    for (const p of pending.filter((x) => x.at === i)) {
      const s = p.signal;
      const mark = bar.o;
      const equityNow = quote + base * mark;
      let side: "buy" | "sell" | null = null;
      let quoteAmt = 0;
      if (s.kind === "buy") {
        side = "buy";
        quoteAmt = Math.min(s.quoteAmount, quote);
      } else if (s.kind === "sell") {
        side = "sell";
        quoteAmt = Math.max(0, Math.min(1, s.fraction)) * base * mark;
      } else {
        const target = Math.max(0, Math.min(1, s.targetBaseWeight)) * equityNow;
        const cur = base * mark;
        if (target > cur) {
          side = "buy";
          quoteAmt = Math.min(target - cur, quote);
        } else if (target < cur) {
          side = "sell";
          quoteAmt = cur - target;
        }
      }
      if (!side || quoteAmt <= 0) continue;
      const price = mark * costMult(side);
      const fee = (quoteAmt * cfg.feeBps) / 10_000;
      if (side === "buy") {
        const spend = quoteAmt;
        const qty = (spend - fee) / price;
        quote -= spend;
        base += qty;
        fills.push({ barIndex: i, t: bar.t, side, price, base: qty, quote: spend, fee });
      } else {
        const qty = Math.min(base, quoteAmt / mark);
        const proceeds = qty * price;
        const f = (proceeds * cfg.feeBps) / 10_000;
        base -= qty;
        quote += proceeds - f;
        fills.push({ barIndex: i, t: bar.t, side, price, base: qty, quote: proceeds, fee: f });
        feesPaid += f;
        traded += proceeds;
        continue;
      }
      feesPaid += fee;
      traded += quoteAmt;
    }
    // 2) Evaluate the strategy on information available at the close of bar i.
    const signal = strategy(bars.slice(0, i + 1), { quote, base });
    if (signal && i + delay < bars.length) pending.push({ at: i + delay, signal });
    else if (signal) warnings.push(`signal at bar ${i} could not be filled before the data ended`);
    equity.push(quote + base * bar.c);
  }
  let peak = equity[0];
  let mdd = 0;
  for (const e of equity) {
    peak = Math.max(peak, e);
    if (peak > 0) mdd = Math.max(mdd, (peak - e) / peak);
  }
  const rets = equity.slice(1).map((e, i) => (equity[i] > 0 ? e / equity[i] - 1 : 0));
  let vol: number | null = null;
  if (rets.length >= 2) {
    const m = rets.reduce((a, b) => a + b, 0) / rets.length;
    vol = Math.sqrt((rets.reduce((a, r) => a + (r - m) ** 2, 0) / (rets.length - 1)) * barsPerYear);
  }
  const finalEquity = equity[equity.length - 1];
  const avgEquity = equity.reduce((a, b) => a + b, 0) / equity.length;
  return {
    label: "backtest",
    fills,
    equity,
    finalEquity,
    totalReturn: finalEquity / cfg.initialQuote - 1,
    benchmarkReturn: bars[bars.length - 1].c / bars[0].o - 1,
    maxDrawdown: mdd,
    annualizedVolatility: vol,
    turnover: avgEquity > 0 ? traded / avgEquity : 0,
    feesPaid,
    assumptions: [
      `fills at bar open ${delay} bar(s) after the signal`,
      `fee ${cfg.feeBps} bps and slippage ${cfg.slippageBps} bps on every fill`,
      "no partial fills, liquidity limits or funding costs modeled",
      "past performance does not guarantee future results",
    ],
    warnings,
  };
}

/** Dollar-cost averaging: buy `quoteAmount` every `everyBars` bars. */
export const dcaStrategy =
  (quoteAmount: number, everyBars: number): StrategyFn =>
  (h) =>
    (h.length - 1) % everyBars === 0 ? { kind: "buy", quoteAmount } : null;

/** Threshold rebalance to a target base weight when drift exceeds `driftBps`. */
export const rebalanceStrategy =
  (targetBaseWeight: number, driftBps: number): StrategyFn =>
  (h, s) => {
    const px = h[h.length - 1].c;
    const eq = s.quote + s.base * px;
    if (eq <= 0) return null;
    const w = (s.base * px) / eq;
    return Math.abs(w - targetBaseWeight) * 10_000 >= driftBps
      ? { kind: "rebalance", targetBaseWeight }
      : null;
  };
