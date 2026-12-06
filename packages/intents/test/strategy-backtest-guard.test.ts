import { describe, expect, it } from "vitest";
import {
  backtest,
  dcaStrategy,
  guardProposal,
  rebalanceStrategy,
  validateIntent,
  validateStrategy,
  type Bar,
  type FinancialIntent,
  type StrategyGraph,
} from "../src/index.js";
import { NOW, USDT, WPOT, accumulateIntent } from "./fixtures.js";

const ctx = {
  supportedProtocols: ["portalswap"],
  maxSpendCeiling: 10_000n,
  minCooldownSeconds: 300,
};
const protection = {
  maxSpend: "1000",
  maxSlippageBps: 100,
  dailyLimit: 4,
  cooldownSeconds: 600,
  manualApproval: true,
};

function graph(): StrategyGraph {
  return {
    id: "s",
    version: 1,
    nodes: [
      { id: "t", type: "trigger", kind: "interval", params: { everySeconds: 3600 } },
      { id: "c", type: "condition", kind: "lt", params: { metric: "price", value: "1" } },
      { id: "p", type: "protection", config: protection },
      { id: "a", type: "action", kind: "buy", protocol: "portalswap", params: { amount: "100" } },
    ],
    edges: [
      { from: "t", to: "c" },
      { from: "c", to: "p" },
      { from: "p", to: "a" },
    ],
  };
}

describe("validateStrategy", () => {
  it("accepts a guarded, acyclic strategy", () => {
    expect(validateStrategy(graph(), ctx)).toEqual([]);
  });
  it("rejects loops, unguarded spending, unsupported protocols and unreachable nodes", () => {
    const g = graph();
    g.edges.push({ from: "a", to: "c" });
    expect(validateStrategy(g, ctx).map((i) => i.code)).toContain("cycle");

    const unguarded = graph();
    unguarded.edges = [
      { from: "t", to: "c" },
      { from: "c", to: "a" },
      { from: "c", to: "p" },
    ];
    expect(validateStrategy(unguarded, ctx).map((i) => i.code)).toContain("unguarded-spend");

    const bypass = graph();
    bypass.edges.push({ from: "t", to: "a" }); // a second path skips the protection
    expect(validateStrategy(bypass, ctx).map((i) => i.code)).toContain("unguarded-spend");

    const proto = graph();
    (proto.nodes[3] as { protocol?: string }).protocol = "random-dex";
    expect(validateStrategy(proto, ctx).map((i) => i.code)).toContain("unsupported-protocol");

    const orphan = graph();
    orphan.nodes.push({ id: "z", type: "action", kind: "notify", params: {} });
    expect(validateStrategy(orphan, ctx).map((i) => i.code)).toContain("unreachable");
  });
  it("rejects unbounded spend and too-frequent intervals", () => {
    const g = graph();
    (g.nodes[2] as { config: typeof protection }).config = {
      ...protection,
      maxSpend: "0",
      cooldownSeconds: 10,
    };
    (g.nodes[0] as { params: Record<string, number> }).params = { everySeconds: 5 };
    const codes = validateStrategy(g, ctx).map((i) => i.code);
    expect(codes).toEqual(expect.arrayContaining(["unbounded-spend", "cooldown", "interval"]));
    const big = graph();
    (big.nodes[2] as { config: typeof protection }).config = { ...protection, maxSpend: "20000" };
    expect(validateStrategy(big, ctx).map((i) => i.code)).toContain("spend-ceiling");
  });
});

const bars = (closes: number[]): Bar[] =>
  closes.map((c, i) => ({
    t: i * 86_400_000,
    o: i === 0 ? c : closes[i - 1],
    h: Math.max(c, i ? closes[i - 1] : c),
    l: Math.min(c, i ? closes[i - 1] : c),
    c,
  }));

describe("backtest", () => {
  it("fills at the next bar's open (no look-ahead)", () => {
    const b = bars([100, 50, 200]);
    // A strategy that "knows" bar 0 closes at 100 buys; fill must be at bar 1's open (=100), not bar 0.
    const r = backtest(
      b,
      (h) => (h.length === 1 ? { kind: "buy", quoteAmount: 1000 } : null),
      { initialQuote: 1000, feeBps: 0, slippageBps: 0 },
      365,
    );
    expect(r.fills[0]).toMatchObject({ barIndex: 1, price: 100, base: 10 });
    expect(r.finalEquity).toBe(2000);
    expect(r.label).toBe("backtest");
    expect(() =>
      backtest(b, () => null, { initialQuote: 1, feeBps: 0, slippageBps: 0, delayBars: 0 }, 365),
    ).toThrow(/look-ahead/);
  });
  it("charges fees and slippage and reports risk metrics", () => {
    const b = bars([100, 100, 100, 100, 100]);
    const r = backtest(
      b,
      dcaStrategy(100, 1),
      { initialQuote: 1000, feeBps: 30, slippageBps: 20 },
      365,
    );
    expect(r.fills).toHaveLength(4);
    expect(r.feesPaid).toBeCloseTo(1.2, 10);
    expect(r.totalReturn).toBeLessThan(0);
    expect(r.warnings).toHaveLength(1); // final bar's signal cannot fill
    expect(r.assumptions.join(" ")).toContain("past performance");
  });
  it("rebalance strategy computes drawdown and benchmark", () => {
    const b = bars([100, 120, 80, 100, 130, 90, 110]);
    const r = backtest(
      b,
      rebalanceStrategy(0.5, 500),
      { initialQuote: 1000, feeBps: 10, slippageBps: 10 },
      365,
    );
    expect(r.maxDrawdown).toBeGreaterThan(0);
    expect(r.benchmarkReturn).toBeCloseTo(0.1, 10);
    expect(r.turnover).toBeGreaterThan(0);
  });
});

describe("guardProposal", () => {
  const intent = validateIntent(accumulateIntent()).intent as FinancialIntent;
  it("allows a typed swap inside the intent's bounds but still requires approval", () => {
    const d = guardProposal(
      {
        type: "swap",
        protocol: "portalswap",
        sell: USDT,
        buy: WPOT,
        amount: "100",
        maxSlippageBps: 50,
      },
      intent,
      NOW,
    );
    expect(d.allowed).toBe(true);
    expect(d.requiresUserApproval).toBe(true);
  });
  it("rejects raw calldata, permission changes and out-of-bounds actions", () => {
    expect(
      guardProposal(
        {
          type: "swap",
          protocol: "portalswap",
          sell: USDT,
          buy: WPOT,
          amount: "1",
          maxSlippageBps: 1,
          calldata: "0xdead",
        },
        intent,
        NOW,
      ).reasons[0],
    ).toMatch(/cannot set calldata/);
    expect(
      guardProposal({ type: "notify", message: "ok", policy: { maxSpend: "∞" } }, intent, NOW)
        .allowed,
    ).toBe(false);
    expect(
      guardProposal(
        {
          type: "swap",
          protocol: "portalswap",
          sell: USDT,
          buy: WPOT,
          amount: "101",
          maxSlippageBps: 50,
        },
        intent,
        NOW,
      ).reasons,
    ).toContain("amount exceeds the per-execution limit");
    expect(
      guardProposal(
        { type: "swap", protocol: "evil", sell: USDT, buy: WPOT, amount: "1", maxSlippageBps: 500 },
        intent,
        NOW,
      ).reasons,
    ).toEqual(
      expect.arrayContaining(["protocol evil is not allowed", "slippage exceeds the intent limit"]),
    );
    expect(
      guardProposal({ type: "transfer", to: "attacker", amount: "1" }, intent, NOW).allowed,
    ).toBe(false);
    expect(
      guardProposal(
        {
          type: "deposit",
          protocol: "portalswap",
          asset: "eip155:1/erc20:0x0000000000000000000000000000000000000001",
          amount: "1",
        },
        intent,
        NOW,
      ).reasons[0],
    ).toMatch(/not allowed/);
    const ro = { ...intent, authorization: "read-only" as const };
    expect(
      guardProposal({ type: "deposit", protocol: "portalswap", asset: USDT, amount: "1" }, ro, NOW)
        .allowed,
    ).toBe(false);
  });
});
