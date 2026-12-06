import type { Bar, StrategyGraph, StrategyValidationContext } from "@seam/intents";

export const CTX: StrategyValidationContext = {
  supportedProtocols: ["portaldot-native-dex"],
  maxSpendCeiling: 10n ** 12n,
  minCooldownSeconds: 60,
};
export const DEX = "portaldot-native-dex";

/** Deterministic hourly bars: a trend plus a cycle. */
export function bars(n: number, start = 1_700_000_000, drift = 0.0005, amp = 0.05): Bar[] {
  const out: Bar[] = [];
  let prev = 100;
  for (let i = 0; i < n; i += 1) {
    const c = 100 * (1 + drift * i) * (1 + amp * Math.sin(i / 12));
    out.push({
      t: start + i * 3600,
      o: prev,
      h: Math.max(prev, c) * 1.001,
      l: Math.min(prev, c) * 0.999,
      c,
    });
    prev = c;
  }
  return out;
}

export function dca(
  opts: {
    maxSpend?: string;
    every?: number;
    amount?: string;
    manual?: boolean;
    slip?: number;
  } = {},
): StrategyGraph {
  return {
    id: "x",
    version: 1,
    nodes: [
      {
        id: "t",
        type: "trigger",
        kind: "interval",
        params: { everySeconds: opts.every ?? 86_400 },
      },
      {
        id: "p",
        type: "protection",
        config: {
          maxSpend: opts.maxSpend ?? "500000000",
          maxLossBps: 1000,
          maxSlippageBps: opts.slip ?? 50,
          dailyLimit: 2,
          cooldownSeconds: 3600,
          manualApproval: opts.manual ?? true,
        },
      },
      {
        id: "a",
        type: "action",
        kind: "buy",
        protocol: DEX,
        params: { quoteAmount: opts.amount ?? "100000000" },
      },
    ],
    edges: [
      { from: "t", to: "p" },
      { from: "p", to: "a" },
    ],
  };
}
