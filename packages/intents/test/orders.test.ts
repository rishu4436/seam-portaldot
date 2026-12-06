import { describe, expect, it } from "vitest";
import {
  applyOutcome,
  evaluateOrder,
  minOutFor,
  newOrderState,
  validateOrder,
  type Order,
} from "../src/index.js";

const W = 10n ** 18n;
const base = {
  id: "o",
  owner: "u",
  base: "asset:1",
  quote: "native",
  execution: "keeper" as const,
  createdAt: 0,
  expiresAt: 10_000,
  maxSlippageBps: 100,
};
const obs = (price: bigint, at = 100) => ({ priceWad: price, observedAt: at, source: "test" });

describe("advanced orders", () => {
  it("limit buy fills only at or below the limit, bounded by the limit price", () => {
    const o: Order = { ...base, kind: "limit", side: "buy", limitPriceWad: 2n * W, amountIn: 100n };
    expect(evaluateOrder(o, newOrderState(), obs(3n * W), 100).action).toBe("wait");
    expect(evaluateOrder(o, newOrderState(), obs(2n * W), 100)).toMatchObject({
      action: "execute",
      side: "buy",
      worstPriceWad: 2n * W,
    });
  });

  it("stop-loss and take-profit trigger as bounded market sells", () => {
    const sl: Order = { ...base, kind: "stop-loss", stopPriceWad: W, amountIn: 5n };
    expect(evaluateOrder(sl, newOrderState(), obs(W + 1n), 100).action).toBe("wait");
    expect(evaluateOrder(sl, newOrderState(), obs(W / 2n), 100)).toMatchObject({
      action: "execute",
      side: "sell",
      worstPriceWad: ((W / 2n) * 99n) / 100n,
    });
    const tp: Order = { ...base, kind: "take-profit", targetPriceWad: 3n * W, amountIn: 5n };
    expect(evaluateOrder(tp, newOrderState(), obs(3n * W), 100).action).toBe("execute");
  });

  it("trailing stop follows the peak", () => {
    const o: Order = { ...base, kind: "trailing-stop", trailBps: 1000, amountIn: 1n };
    const s = newOrderState();
    expect(evaluateOrder(o, s, obs(10n * W), 100).action).toBe("wait");
    expect(evaluateOrder(o, s, obs(12n * W), 101).action).toBe("wait");
    expect(s.peakPriceWad).toBe(12n * W);
    expect(evaluateOrder(o, s, obs(11n * W), 102).action).toBe("wait");
    expect(evaluateOrder(o, s, obs((108n * W) / 10n), 103).action).toBe("execute");
  });

  it("OCO fires one leg and is then done", () => {
    const o: Order = {
      ...base,
      kind: "oco",
      takeProfitPriceWad: 3n * W,
      stopPriceWad: W,
      amountIn: 1n,
    };
    const s = newOrderState();
    const d = evaluateOrder(o, s, obs(W / 2n), 100);
    expect(d).toMatchObject({ action: "execute" });
    expect(s.leg).toBe("stop");
    applyOutcome(o, s, { at: 100, executed: true, filledIn: 1n, event: "filled" });
    expect(s.status).toBe("filled");
    expect(evaluateOrder(o, s, obs(4n * W), 101).action).toBe("wait");
  });

  it("recurring and TWAP orders respect intervals and split exactly", () => {
    const r: Order = {
      ...base,
      kind: "recurring",
      side: "buy",
      everySeconds: 600,
      amountIn: 10n,
      maxRuns: 2,
    };
    const rs = newOrderState();
    expect(evaluateOrder(r, rs, obs(W), 100).action).toBe("execute");
    applyOutcome(r, rs, { at: 100, executed: true, filledIn: 10n, event: "run" });
    expect(rs.status).toBe("open");
    expect(evaluateOrder(r, rs, obs(W, 500), 500).action).toBe("wait");
    expect(evaluateOrder(r, rs, obs(W, 700), 700).action).toBe("execute");
    applyOutcome(r, rs, { at: 700, executed: true, filledIn: 10n, event: "run" });
    expect(rs.status).toBe("filled");

    const t: Order = {
      ...base,
      kind: "twap",
      side: "sell",
      totalIn: 100n,
      slices: 3,
      windowSeconds: 300,
    };
    const ts = newOrderState();
    const amounts: bigint[] = [];
    for (const now of [10, 50, 120, 210, 260]) {
      const d = evaluateOrder(t, ts, obs(W, now), now);
      if (d.action === "execute") {
        amounts.push(d.amountIn);
        applyOutcome(t, ts, { at: now, executed: true, filledIn: d.amountIn, event: "slice" });
      }
    }
    expect(amounts).toEqual([33n, 33n, 34n]);
    expect(ts.status).toBe("filled");
  });

  it("alert orders never execute; stale prices and expiry are handled", () => {
    const o: Order = {
      ...base,
      execution: "alert",
      kind: "limit",
      side: "sell",
      limitPriceWad: W,
      amountIn: 1n,
    };
    expect(evaluateOrder(o, newOrderState(), obs(2n * W), 100).action).toBe("alert");
    expect(evaluateOrder(o, newOrderState(), obs(2n * W, 0), 100).action).toBe("wait");
    expect(evaluateOrder(o, newOrderState(), obs(2n * W, 10_000), 10_000).action).toBe("expire");
  });

  it("validates orders and converts worst price to minimum output", () => {
    expect(
      validateOrder({
        ...base,
        kind: "oco",
        takeProfitPriceWad: W,
        stopPriceWad: 2n * W,
        amountIn: 1n,
      }),
    ).toContain("stop must be below take-profit");
    expect(
      validateOrder({
        ...base,
        maxSlippageBps: 900,
        kind: "twap",
        side: "buy",
        totalIn: 0n,
        slices: 1,
        windowSeconds: 10,
      }),
    ).toHaveLength(4);
    // buy base (10 dec) with 1 quote (14 dec) at 0.002 quote/base -> 500 base
    expect(minOutFor("buy", 10n ** 14n, 2n * 10n ** 15n, 10, 14)).toBe(500n * 10n ** 10n);
    expect(minOutFor("sell", 500n * 10n ** 10n, 2n * 10n ** 15n, 10, 14)).toBe(10n ** 14n);
  });
});
