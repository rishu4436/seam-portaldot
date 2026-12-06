/**
 * Advanced orders evaluated by a keeper (SEAM worker). Portaldot V3 has no native order book, so
 * every executable order here is a keeper order: when its condition holds on an executable quote,
 * the keeper runs one bounded intent through the Financial Engine. Alert orders only notify; an
 * alert is not an executed order. Fills are never guaranteed (volatility, thin liquidity, outages,
 * keeper downtime), and a triggered order can still fail its minimum-output check.
 *
 * Prices are WAD-scaled "quote asset per base asset" (e.g. tPOT per DUCAT).
 */

export type OrderSide = "buy" | "sell";
export type Execution = "keeper" | "alert";

interface Base {
  id: string;
  owner: string;
  base: string;
  quote: string;
  execution: Execution;
  createdAt: number;
  expiresAt: number;
  /** Max acceptable slippage against the observed executable price, bps. */
  maxSlippageBps: number;
}

export type Order =
  | (Base & { kind: "limit"; side: OrderSide; limitPriceWad: bigint; amountIn: bigint })
  | (Base & { kind: "stop-loss"; stopPriceWad: bigint; amountIn: bigint })
  | (Base & { kind: "take-profit"; targetPriceWad: bigint; amountIn: bigint })
  | (Base & { kind: "trailing-stop"; trailBps: number; amountIn: bigint })
  | (Base & { kind: "oco"; takeProfitPriceWad: bigint; stopPriceWad: bigint; amountIn: bigint })
  | (Base & {
      kind: "recurring";
      side: OrderSide;
      everySeconds: number;
      amountIn: bigint;
      maxRuns: number;
    })
  | (Base & {
      kind: "twap";
      side: OrderSide;
      totalIn: bigint;
      slices: number;
      windowSeconds: number;
    });

export interface OrderState {
  status: "open" | "triggered" | "filled" | "cancelled" | "expired" | "failed";
  /** Highest observed price, for trailing stops. */
  peakPriceWad?: bigint;
  runs: number;
  filledIn: bigint;
  lastRunAt?: number;
  /** Which OCO leg fired. */
  leg?: "take-profit" | "stop";
  history: { at: number; event: string }[];
}

export interface PriceObservation {
  /** Executable price for this order's size (quote per base, WAD), not a mid price. */
  priceWad: bigint;
  observedAt: number;
  source: string;
}

export type Decision =
  | { action: "wait"; reason: string }
  | { action: "expire" }
  | { action: "alert"; reason: string }
  | {
      action: "execute";
      side: OrderSide;
      amountIn: bigint;
      /** Worst acceptable price for this fill (quote per base, WAD). */
      worstPriceWad: bigint;
      reason: string;
    };

const WAD = 10n ** 18n;
const BPS = 10_000n;
export const newOrderState = (): OrderState => ({
  status: "open",
  runs: 0,
  filledIn: 0n,
  history: [],
});

export function validateOrder(o: Order): string[] {
  const p: string[] = [];
  if (o.expiresAt <= o.createdAt) p.push("expiry must be after creation");
  if (o.maxSlippageBps < 0 || o.maxSlippageBps > 500) p.push("slippage must be 0-500 bps");
  if (o.base === o.quote) p.push("base and quote must differ");
  const pos = (v: bigint, n: string) => v <= 0n && p.push(`${n} must be positive`);
  switch (o.kind) {
    case "limit":
      pos(o.limitPriceWad, "limit price");
      pos(o.amountIn, "amount");
      break;
    case "stop-loss":
      pos(o.stopPriceWad, "stop price");
      pos(o.amountIn, "amount");
      break;
    case "take-profit":
      pos(o.targetPriceWad, "target price");
      pos(o.amountIn, "amount");
      break;
    case "trailing-stop":
      if (o.trailBps <= 0 || o.trailBps >= 5000) p.push("trail must be 1-4999 bps");
      pos(o.amountIn, "amount");
      break;
    case "oco":
      if (o.stopPriceWad >= o.takeProfitPriceWad) p.push("stop must be below take-profit");
      pos(o.stopPriceWad, "stop price");
      pos(o.amountIn, "amount");
      break;
    case "recurring":
      if (o.everySeconds < 300) p.push("interval must be at least 300 s");
      if (o.maxRuns < 1 || o.maxRuns > 1000) p.push("runs must be 1-1000");
      pos(o.amountIn, "amount");
      break;
    case "twap":
      if (o.slices < 2 || o.slices > 200) p.push("slices must be 2-200");
      if (o.windowSeconds < o.slices * 60) p.push("window must allow at least 60 s per slice");
      pos(o.totalIn, "total");
      break;
  }
  return p;
}

const worst = (side: OrderSide, ref: bigint, slipBps: number) =>
  side === "buy" ? (ref * (BPS + BigInt(slipBps))) / BPS : (ref * (BPS - BigInt(slipBps))) / BPS;

/** Pure evaluation of one order against one fresh price observation. */
export function evaluateOrder(
  o: Order,
  s: OrderState,
  obs: PriceObservation,
  nowSeconds: number,
  maxObservationAgeSeconds = 60,
): Decision {
  if (s.status !== "open") return { action: "wait", reason: `order is ${s.status}` };
  if (nowSeconds >= o.expiresAt) return { action: "expire" };
  if (nowSeconds - obs.observedAt > maxObservationAgeSeconds || obs.priceWad <= 0n)
    return { action: "wait", reason: "price observation is stale or invalid" };
  const p = obs.priceWad;
  const fire = (
    side: OrderSide,
    amountIn: bigint,
    worstPriceWad: bigint,
    reason: string,
  ): Decision =>
    o.execution === "alert"
      ? { action: "alert", reason }
      : { action: "execute", side, amountIn, worstPriceWad, reason };

  switch (o.kind) {
    case "limit":
      // Buy at or below the limit; sell at or above. The limit itself bounds the fill.
      if (o.side === "buy" ? p <= o.limitPriceWad : p >= o.limitPriceWad)
        return fire(
          o.side,
          o.amountIn,
          o.limitPriceWad,
          `price ${p} crossed limit ${o.limitPriceWad}`,
        );
      return { action: "wait", reason: "limit not reached" };
    case "take-profit":
      if (p >= o.targetPriceWad)
        return fire("sell", o.amountIn, worst("sell", p, o.maxSlippageBps), "target reached");
      return { action: "wait", reason: "target not reached" };
    case "stop-loss":
      // A stop becomes a market sell bounded by slippage; it does not guarantee the stop price.
      if (p <= o.stopPriceWad)
        return fire("sell", o.amountIn, worst("sell", p, o.maxSlippageBps), "stop reached");
      return { action: "wait", reason: "stop not reached" };
    case "trailing-stop": {
      const peak = s.peakPriceWad === undefined || p > s.peakPriceWad ? p : s.peakPriceWad;
      s.peakPriceWad = peak;
      const trigger = (peak * (BPS - BigInt(o.trailBps))) / BPS;
      if (p <= trigger)
        return fire(
          "sell",
          o.amountIn,
          worst("sell", p, o.maxSlippageBps),
          `fell ${o.trailBps} bps from peak ${peak}`,
        );
      return { action: "wait", reason: `trigger at ${trigger}` };
    }
    case "oco":
      if (p >= o.takeProfitPriceWad) {
        s.leg = "take-profit";
        return fire(
          "sell",
          o.amountIn,
          worst("sell", p, o.maxSlippageBps),
          "take-profit leg (stop leg cancelled)",
        );
      }
      if (p <= o.stopPriceWad) {
        s.leg = "stop";
        return fire(
          "sell",
          o.amountIn,
          worst("sell", p, o.maxSlippageBps),
          "stop leg (take-profit leg cancelled)",
        );
      }
      return { action: "wait", reason: "neither leg reached" };
    case "recurring":
      if (s.runs >= o.maxRuns) return { action: "wait", reason: "all runs done" };
      if (s.lastRunAt !== undefined && nowSeconds - s.lastRunAt < o.everySeconds)
        return { action: "wait", reason: "interval not elapsed" };
      return fire(
        o.side,
        o.amountIn,
        worst(o.side, p, o.maxSlippageBps),
        `run ${s.runs + 1} of ${o.maxRuns}`,
      );
    case "twap": {
      if (s.runs >= o.slices) return { action: "wait", reason: "all slices done" };
      const sliceEvery = o.windowSeconds / o.slices;
      const due = Math.floor((nowSeconds - o.createdAt) / sliceEvery) + 1;
      if (s.runs >= Math.min(due, o.slices))
        return { action: "wait", reason: "next slice not due" };
      const isLast = s.runs === o.slices - 1;
      const amount = isLast ? o.totalIn - s.filledIn : o.totalIn / BigInt(o.slices);
      return fire(
        o.side,
        amount,
        worst(o.side, p, o.maxSlippageBps),
        `slice ${s.runs + 1} of ${o.slices}`,
      );
    }
  }
}

/** Record the outcome of an execution or alert, moving the order to its next status. */
export function applyOutcome(
  o: Order,
  s: OrderState,
  outcome: { at: number; executed: boolean; filledIn?: bigint; event: string; failed?: boolean },
): OrderState {
  s.history.push({ at: outcome.at, event: outcome.event });
  if (outcome.failed) {
    s.status = "failed";
    return s;
  }
  s.runs += 1;
  s.lastRunAt = outcome.at;
  s.filledIn += outcome.filledIn ?? 0n;
  const repeating =
    o.kind === "recurring" ? s.runs < o.maxRuns : o.kind === "twap" ? s.runs < o.slices : false;
  if (!repeating) s.status = outcome.executed ? "filled" : "triggered";
  return s;
}

/** Minimum output for a fill: amountIn converted at the worst acceptable price. */
export function minOutFor(
  side: OrderSide,
  amountIn: bigint,
  worstPriceWad: bigint,
  baseDecimals: number,
  quoteDecimals: number,
): bigint {
  const b = 10n ** BigInt(baseDecimals);
  const q = 10n ** BigInt(quoteDecimals);
  // buy: spend quote, receive base = amountIn / price ; sell: spend base, receive quote = amountIn * price
  return side === "buy"
    ? (amountIn * WAD * b) / (worstPriceWad * q)
    : (amountIn * worstPriceWad * q) / (WAD * b);
}

/**
 * A single-use, bounded intent for one keeper fill. Spend caps equal the fill amount, it expires
 * within the hour and allows exactly one protocol, so the Financial Engine re-checks everything.
 */
export function orderFillIntent(
  o: Order,
  d: Extract<Decision, { action: "execute" }>,
  opts: {
    account: string;
    ownerNetwork: string;
    network: string;
    protocol: string;
    baseAssetKey: string;
    quoteAssetKey: string;
    nowSeconds: number;
    authorization?: "explicit-approval" | "bounded-automation";
  },
) {
  const pay = d.side === "buy" ? opts.quoteAssetKey : opts.baseAssetKey;
  const buy = d.side === "buy" ? opts.baseAssetKey : opts.quoteAssetKey;
  const amount = d.amountIn.toString();
  return {
    version: "seam.intent/v1" as const,
    owner: { account: opts.account, network: opts.ownerNetwork },
    strategyId: `order-${o.id}`.slice(0, 64),
    network: opts.network,
    allowedAssets: [opts.quoteAssetKey, opts.baseAssetKey],
    allowedProtocols: [opts.protocol],
    objective: {
      kind: "accumulate" as const,
      buyAsset: buy,
      payAsset: pay,
      amountPerExecution: amount,
    },
    initialCapital: amount,
    capitalAsset: pay,
    limits: {
      maxSpendTotal: amount,
      maxSpendPerExecution: amount,
      maxExecutionsPerDay: 96,
      maxSlippageBps: Math.max(o.maxSlippageBps, 1),
      maxFeeBps: 300,
      cooldownSeconds: 60,
    },
    conditions: [],
    schedule: { everySeconds: 86_400 },
    authorization: opts.authorization ?? ("explicit-approval" as const),
    createdAt: opts.nowSeconds - 5,
    expiresAt: opts.nowSeconds + 3600,
    revoked: false,
    dependsOn: [],
    expectedOutcome: `${o.kind} order ${o.id}: ${d.reason}`.slice(0, 500),
  };
}
