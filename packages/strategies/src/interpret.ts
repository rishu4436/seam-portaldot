/**
 * Turns a validated strategy graph into a backtest/paper StrategyFn. Only a declared subset of nodes is executable
 * here; anything else makes the strategy "not backtestable" with the reason, instead of being silently skipped.
 *
 * Semantics (deterministic): at each bar, triggers are evaluated in node order; from a firing trigger the graph is
 * walked depth-first in edge order; a failing condition stops that branch; the first permitted action reached
 * becomes the bar's signal. Protection nodes on the path cap spend (cumulative quote spent by buys), enforce the
 * cooldown and the daily execution limit. Amounts in node params are integer base units of the dataset's quote asset.
 */
import type { Bar, Signal, StrategyFn, StrategyGraph, StrategyNode } from "@seam/intents";

export interface InterpretOptions {
  /** Decimals of the dataset's quote asset, to convert base-unit params to the backtester's float units. */
  quoteDecimals: number;
}

const TRIGGERS = new Set(["interval", "price", "volatility"]);
const CONDITIONS = new Set(["gt", "lt", "pct-change", "balance", "time-window"]);
const ACTIONS = new Set(["buy", "sell", "rebalance", "notify"]);

export function backtestability(g: StrategyGraph): { ok: boolean; unsupported: string[] } {
  const unsupported: string[] = [];
  for (const n of g.nodes) {
    if (n.type === "trigger" && !TRIGGERS.has(n.kind))
      unsupported.push(`${n.id}: trigger ${n.kind}`);
    if (n.type === "condition" && !CONDITIONS.has(n.kind))
      unsupported.push(`${n.id}: condition ${n.kind}`);
    if (n.type === "action" && !ACTIONS.has(n.kind)) unsupported.push(`${n.id}: action ${n.kind}`);
  }
  return { ok: unsupported.length === 0, unsupported };
}

const num = (v: string | number | undefined, name: string): number => {
  const x = typeof v === "number" ? v : Number(v);
  if (v === undefined || !Number.isFinite(x)) throw new Error(`parameter ${name} must be a number`);
  return x;
};
const units = (v: string | number | undefined, name: string, dec: number): number => {
  if (typeof v !== "string" || !/^(0|[1-9]\d*)$/.test(v))
    throw new Error(`parameter ${name} must be integer base units as a string`);
  return Number(BigInt(v)) / 10 ** dec;
};

/** Build a fresh, stateful StrategyFn (one per run). Throws if the graph is not backtestable. */
export function interpretStrategy(g: StrategyGraph, o: InterpretOptions): StrategyFn {
  const b = backtestability(g);
  if (!b.ok) throw new Error(`strategy is not backtestable: ${b.unsupported.join("; ")}`);
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const out = new Map<string, string[]>();
  for (const n of g.nodes) out.set(n.id, []);
  for (const e of g.edges) out.get(e.from)?.push(e.to);
  const spent = new Map<string, number>();
  const fills = new Map<string, number[]>(); // protection id -> fill timestamps

  const triggerFires = (n: Extract<StrategyNode, { type: "trigger" }>, h: readonly Bar[]) => {
    const i = h.length - 1;
    const px = h[i]!.c;
    if (n.kind === "interval") {
      const every =
        n.params.everyBars !== undefined
          ? num(n.params.everyBars, "everyBars")
          : i > 0
            ? Math.max(
                1,
                Math.round(num(n.params.everySeconds, "everySeconds") / (h[1]!.t - h[0]!.t)),
              )
            : 1;
      return i % Math.max(1, Math.floor(every)) === 0;
    }
    if (n.kind === "price") {
      if (n.params.above !== undefined && px > num(n.params.above, "above")) return true;
      if (n.params.below !== undefined && px < num(n.params.below, "below")) return true;
      return false;
    }
    // volatility: stdev of close-to-close returns over `window` bars above `threshold` (fraction)
    const w = Math.floor(num(n.params.window, "window"));
    if (i < w || w < 2) return false;
    const r: number[] = [];
    for (let k = i - w + 1; k <= i; k += 1) r.push(h[k]!.c / h[k - 1]!.c - 1);
    const m = r.reduce((a, x) => a + x, 0) / r.length;
    const sd = Math.sqrt(r.reduce((a, x) => a + (x - m) ** 2, 0) / (r.length - 1));
    return sd > num(n.params.threshold, "threshold");
  };

  const conditionPasses = (
    n: Extract<StrategyNode, { type: "condition" }>,
    h: readonly Bar[],
    s: { quote: number; base: number },
  ) => {
    const i = h.length - 1;
    const px = h[i]!.c;
    switch (n.kind) {
      case "gt":
        return px > num(n.params.value, "value");
      case "lt":
        return px < num(n.params.value, "value");
      case "pct-change": {
        const lb = Math.floor(num(n.params.lookbackBars, "lookbackBars"));
        if (lb < 1 || i < lb) return false;
        const ch = (px / h[i - lb]!.c - 1) * 100;
        if (n.params.minPct !== undefined && ch < num(n.params.minPct, "minPct")) return false;
        if (n.params.maxPct !== undefined && ch > num(n.params.maxPct, "maxPct")) return false;
        return true;
      }
      case "balance":
        return s.quote >= units(n.params.minQuote, "minQuote", o.quoteDecimals);
      case "time-window": {
        // UTC hours [fromHour, toHour)
        const hr = new Date(h[i]!.t * 1000).getUTCHours();
        const f = num(n.params.fromHour, "fromHour");
        const t = num(n.params.toHour, "toHour");
        return f <= t ? hr >= f && hr < t : hr >= f || hr < t;
      }
      default:
        return false;
    }
  };

  const signalOf = (n: Extract<StrategyNode, { type: "action" }>): Signal => {
    if (n.kind === "buy")
      return {
        kind: "buy",
        quoteAmount: units(n.params.quoteAmount, "quoteAmount", o.quoteDecimals),
      };
    if (n.kind === "sell") return { kind: "sell", fraction: num(n.params.fraction, "fraction") };
    if (n.kind === "rebalance")
      return {
        kind: "rebalance",
        targetBaseWeight: num(n.params.targetBaseWeight, "targetBaseWeight"),
      };
    return null; // notify: no trade
  };

  const permitted = (prots: string[], sig: NonNullable<Signal>, t: number): boolean => {
    for (const pid of prots) {
      const p = byId.get(pid) as Extract<StrategyNode, { type: "protection" }>;
      const ts = fills.get(pid) ?? [];
      const last = ts.at(-1);
      if (last !== undefined && t - last < p.config.cooldownSeconds) return false;
      if (ts.filter((x) => t - x < 86_400).length >= p.config.dailyLimit) return false;
      if (sig.kind === "buy") {
        const cap = units(p.config.maxSpend, "maxSpend", o.quoteDecimals);
        if ((spent.get(pid) ?? 0) + sig.quoteAmount > cap + 1e-12) return false;
      }
    }
    return true;
  };

  return (h, s) => {
    const t = h[h.length - 1]!.t;
    for (const trig of g.nodes) {
      if (trig.type !== "trigger" || !triggerFires(trig, h)) continue;
      const stack: { id: string; prots: string[] }[] = [{ id: trig.id, prots: [] }];
      const seen = new Set<string>();
      while (stack.length) {
        const { id, prots } = stack.shift()!;
        if (seen.has(id)) continue;
        seen.add(id);
        const n = byId.get(id)!;
        let nextProts = prots;
        if (n.type === "condition" && !conditionPasses(n, h, s)) continue;
        if (n.type === "protection") nextProts = [...prots, n.id];
        if (n.type === "action") {
          const sig = signalOf(n);
          if (sig && prots.length > 0 && permitted(prots, sig, t)) {
            for (const pid of prots) {
              fills.set(pid, [...(fills.get(pid) ?? []), t]);
              if (sig.kind === "buy") spent.set(pid, (spent.get(pid) ?? 0) + sig.quoteAmount);
            }
            return sig;
          }
          continue;
        }
        stack.unshift(...(out.get(id) ?? []).map((x) => ({ id: x, prots: nextProts })));
      }
    }
    return null;
  };
}
