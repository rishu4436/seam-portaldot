import { describe, expect, it } from "vitest";
import {
  SpendLedger,
  approve,
  canonicalJson,
  intentActive,
  intentDigest,
  planDigest,
  revalidateApproval,
  validateIntent,
  type ExecutionPlan,
  type FinancialIntent,
} from "../src/index.js";
import { NOW, USDT, WPOT, accumulateIntent } from "./fixtures.js";

const valid = () => validateIntent(accumulateIntent()).intent as FinancialIntent;

describe("intent schema", () => {
  it("accepts a bounded accumulation intent", () => {
    const r = validateIntent(accumulateIntent());
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
  });
  it.each([
    [
      "per-execution above total",
      { limits: { ...accumulateIntent().limits, maxSpendPerExecution: "600" } },
      "cannot exceed maxSpendTotal",
    ],
    [
      "total above capital",
      {
        initialCapital: "100",
        limits: { ...accumulateIntent().limits, maxSpendPerExecution: "50" },
        objective: { ...accumulateIntent().objective, amountPerExecution: "50" },
      },
      "cannot exceed initialCapital",
    ],
    ["float amounts", { initialCapital: "1000.5" }, "integer base units"],
    ["ticker assets", { allowedAssets: ["USDT"] }, "chain-qualified"],
    ["objective asset not allowed", { allowedAssets: [USDT] }, "is not in allowedAssets"],
    [
      "excess slippage",
      { limits: { ...accumulateIntent().limits, maxSlippageBps: 900 } },
      "slippage above 5%",
    ],
    ["expiry too long", { expiresAt: NOW + 400 * 86_400 }, "within one year"],
    ["accumulate without schedule", { schedule: undefined }, "needs a schedule"],
    ["unknown fields", { backdoor: true }, "Unrecognized key"],
    ["self dependency", { dependsOn: ["dca-wpot"] }, "depend on itself"],
  ])("rejects %s", (_name, over, msg) => {
    const r = validateIntent(accumulateIntent(over));
    expect(r.ok).toBe(false);
    expect(r.errors.map((e) => e.message).join(" | ")).toContain(msg);
  });
  it("validates rebalance weights", () => {
    const r = validateIntent(
      accumulateIntent({
        objective: {
          kind: "rebalance",
          targets: [
            { asset: USDT, weightBps: 5000 },
            { asset: WPOT, weightBps: 4000 },
          ],
          driftThresholdBps: 500,
        },
      }),
    );
    expect(r.errors.map((e) => e.message).join()).toContain("9000 bps");
  });
  it("requires a protocol allow-list for bounded automation", () => {
    const r = validateIntent(
      accumulateIntent({ authorization: "bounded-automation", allowedProtocols: [] }),
    );
    expect(r.ok).toBe(false);
  });
  it("digests canonically regardless of key order", () => {
    const a = valid();
    const b = Object.fromEntries(Object.entries(a).reverse()) as FinancialIntent;
    expect(Object.keys(b)[0]).not.toBe(Object.keys(a)[0]);
    expect(intentDigest({ ...b })).toBe(intentDigest(a));
    expect(intentDigest({ ...a, strategyId: "other" })).not.toBe(intentDigest(a));
    expect(canonicalJson({ b: 1n, a: [true, null] })).toBe('{"a":[true,null],"b":"1"}');
  });
  it("reports activity state", () => {
    expect(intentActive(valid(), NOW).active).toBe(true);
    expect(intentActive({ ...valid(), revoked: true }, NOW).reason).toBe("revoked");
    expect(intentActive(valid(), NOW + 31 * 86_400).reason).toBe("expired");
  });
});

function plan(
  intent: FinancialIntent,
  over: Partial<ExecutionPlan["material"]> = {},
): ExecutionPlan {
  return {
    intentDigest: intentDigest(intent),
    steps: [
      {
        index: 0,
        action: "swap",
        protocol: "portalswap",
        target: "0xrouter",
        spendAsset: USDT,
        spendAmount: "100",
        receiveAsset: WPOT,
        minReceive: "95",
        feeEstimate: "1",
        callData: "0x1234",
      },
    ],
    material: {
      network: "eip155:420420777",
      runtimeSpecVersion: 3002,
      totalSpend: "100",
      quoteObservedAt: NOW,
      maxFeeTotal: "5",
      ...over,
    },
  };
}

describe("approval binding", () => {
  const intent = valid();
  const p = plan(intent);
  const a = approve(p, "user", NOW, 300, 60);
  const ctx = {
    plan: p,
    intentDigest: intentDigest(intent),
    liveNetwork: "eip155:420420777",
    liveRuntimeSpecVersion: 3002,
    liveFeeTotal: 2n,
    nowSeconds: NOW + 10,
  };
  it("accepts an unchanged plan", () => {
    expect(revalidateApproval(a, ctx)).toEqual([]);
  });
  it("invalidates on any material change", () => {
    const changed = { ...p, steps: [{ ...p.steps[0], minReceive: "1" }] };
    expect(revalidateApproval(a, { ...ctx, plan: changed })).toContain("plan-changed");
    expect(revalidateApproval(a, { ...ctx, liveRuntimeSpecVersion: 3003 })).toEqual([
      "runtime-changed",
    ]);
    expect(revalidateApproval(a, { ...ctx, liveNetwork: "eip155:1" })).toEqual(["network-changed"]);
    expect(revalidateApproval(a, { ...ctx, nowSeconds: NOW + 61 })).toEqual(["quote-stale"]);
    expect(revalidateApproval(a, { ...ctx, nowSeconds: NOW + 301 })).toContain("approval-expired");
    expect(revalidateApproval(a, { ...ctx, liveFeeTotal: 6n })).toEqual(["fee-limit-exceeded"]);
    expect(revalidateApproval(a, { ...ctx, intentDigest: "0xother" })).toContain("intent-changed");
    const bigger = plan(intent, { totalSpend: "200" });
    expect(revalidateApproval(a, { ...ctx, plan: bigger })).toEqual(
      expect.arrayContaining(["plan-changed", "spend-increased"]),
    );
    expect(planDigest(p)).toBe(a.planDigest);
  });
  it("bounds approval lifetime", () => {
    expect(() => approve(p, "u", NOW, 7200, 60)).toThrow();
  });
});

describe("SpendLedger", () => {
  const intent = valid();
  it("enforces per-execution, total, cooldown and daily caps", () => {
    const l = new SpendLedger();
    expect(l.reserve(intent, "a", 101n, NOW)).toMatchObject({
      ok: false,
      reason: "per-execution-cap",
    });
    expect(l.reserve(intent, "a", 100n, NOW).ok).toBe(true);
    expect(l.reserve(intent, "b", 100n, NOW + 60)).toMatchObject({ ok: false, reason: "cooldown" });
    expect(l.reserve(intent, "b", 100n, NOW + 3600).ok).toBe(true);
    expect(l.reserve(intent, "c", 100n, NOW + 7200)).toMatchObject({
      ok: false,
      reason: "daily-limit",
    });
    for (const [k, t] of [
      ["c", 1],
      ["d", 2],
      ["e", 3],
    ] as const)
      expect(l.reserve(intent, k, 100n, NOW + t * 86_400 + 100).ok).toBe(true);
    expect(l.reserve(intent, "f", 1n, NOW + 5 * 86_400)).toMatchObject({
      ok: false,
      reason: "total-cap",
    });
    expect(l.spent("dca-wpot")).toBe(500n);
  });
  it("is idempotent and refuses key reuse with different parameters", () => {
    const l = new SpendLedger();
    const r1 = l.reserve(intent, "k", 50n, NOW);
    const r2 = l.reserve(intent, "k", 50n, NOW + 5);
    expect(r1.ok && r2.ok && r2.duplicate).toBe(true);
    expect(l.spent("dca-wpot")).toBe(50n);
    expect(() => l.reserve(intent, "k", 60n, NOW)).toThrow(/reused/);
  });
  it("releases only unsubmitted reservations", () => {
    const l = new SpendLedger();
    l.reserve(intent, "x", 50n, NOW);
    l.release("x");
    expect(l.spent("dca-wpot")).toBe(0n);
    // A released run may retry under the same key; it is a fresh reservation, not a duplicate.
    const retry = l.reserve(intent, "x", 50n, NOW + 1);
    expect(retry).toMatchObject({ ok: true, duplicate: false, record: { status: "reserved" } });
    l.release("x");
    l.reserve(intent, "y", 50n, NOW);
    l.commit("y");
    expect(() => l.release("y")).toThrow(/committed/);
    expect(l.reserve({ ...intent, revoked: true }, "z", 1n, NOW + 9999)).toMatchObject({
      ok: false,
      reason: "inactive",
    });
  });
});
