import { describe, expect, it } from "vitest";
import {
  AdapterError,
  runAdapterContract,
  unsupported,
  type ProtocolAdapter,
  type Quote,
} from "../src/index.js";

function mockAdapter(): ProtocolAdapter {
  const id = "mock";
  return {
    descriptor: {
      id,
      name: "mock",
      network: "test:1",
      version: "1",
      targets: ["0xpool"],
      securityAssumptions: [],
      risk: { upgradeAuthority: "none", audited: false, notes: [] },
    },
    getCapabilities: () => ({ getQuote: "READ_ONLY_VERIFIED", buildTransaction: "DOCUMENTED" }),
    getHealth: async () => ({ ok: true, network: "test:1", latencyMs: 1, issues: [] }),
    discoverAssets: async () => [],
    getBalances: async () => [],
    getPositions: async () => unsupported(id, "getPositions"),
    getLiquidity: async () => [],
    getQuote: async (r) => ({
      adapter: id,
      quoteId: "q1",
      sell: r.sell,
      buy: r.buy,
      amountIn: r.amountIn,
      quotedOut: "100",
      minOut: "99",
      slippageBps: r.slippageBps,
      estimatedFee: "1",
      createdAt: 1000,
      expiresAt: 2000,
      plan: { id: "q1", minOut: "99" },
    }),
    buildTransaction: async (q: Quote, now = 1500) => {
      if (now >= q.expiresAt) throw new AdapterError("expired", id, "stale");
      if ((q.plan as { minOut: string }).minOut !== q.minOut)
        throw new AdapterError("tampered", id, "invalid-input");
      return { adapter: id, quoteId: q.quoteId, network: "test:1", signingPayload: {} };
    },
    simulateTransaction: async () => ({ ok: true, notes: [] }),
    estimateFees: async () => "1",
    verifyOutcome: async () => ({ status: "unknown", message: "" }),
    getReceipt: async () => ({ status: "unknown", message: "" }),
  };
}

describe("adapter contract", () => {
  it("passes for a conforming adapter", async () => {
    const checks = await runAdapterContract(mockAdapter(), {
      account: "a",
      sell: "x",
      buy: "y",
      amountIn: "10",
      slippageBps: 100,
      feeLimit: "5",
    });
    expect(checks.filter((c) => !c.ok)).toEqual([]);
    expect(checks.length).toBe(8);
  });
  it("fails an adapter that silently emulates missing features or accepts tampered quotes", async () => {
    const bad = {
      ...mockAdapter(),
      getPositions: async () => [],
      buildTransaction: async () => ({
        adapter: "mock",
        quoteId: "q1",
        network: "test:1",
        signingPayload: {},
      }),
    };
    const failed = (
      await runAdapterContract(bad, {
        account: "a",
        sell: "x",
        buy: "y",
        amountIn: "10",
        slippageBps: 100,
        feeLimit: "5",
      })
    )
      .filter((c) => !c.ok)
      .map((c) => c.name);
    expect(failed).toEqual([
      "undeclared getPositions fails as unsupported",
      "expired quote cannot be built",
      "tampered quote is rejected",
    ]);
  });
});
