import { describe, expect, it } from "vitest";
import {
  FinancialEngine,
  SpendLedger,
  type ExecutionPlan,
  type FinancialIntent,
  type PipelineStages,
} from "../src/index.js";
import { NOW, USDT, WPOT, accumulateIntent } from "./fixtures.js";

function stages(over: Partial<PipelineStages> = {}): PipelineStages & { submitted: number } {
  const s = {
    submitted: 0,
    async plan(_i: FinancialIntent, digest: string): Promise<ExecutionPlan> {
      return {
        intentDigest: digest,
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
            callData: "0xabcd",
          },
        ],
        material: {
          network: "eip155:420420777",
          runtimeSpecVersion: 3002,
          totalSpend: "100",
          quoteObservedAt: NOW,
          maxFeeTotal: "5",
        },
      };
    },
    async simulate() {
      return { ok: true, feeTotal: 2n, notes: [] };
    },
    async policy() {
      return { allowed: true, reasons: [] };
    },
    async live() {
      return { network: "eip155:420420777", runtimeSpecVersion: 3002, feeTotal: 2n };
    },
    async submit() {
      s.submitted += 1;
      return { txHashes: ["0xhash"] };
    },
    async finality() {
      return { finalized: true, blockHashes: ["0xblock"] };
    },
    async verify() {
      return { verdict: "verified" as const, details: [] };
    },
    ...over,
  };
  return s;
}

function engine(st: PipelineStages, ledger = new SpendLedger()) {
  return new FinancialEngine({ stages: st, ledger, now: () => NOW + 5 });
}

describe("FinancialEngine", () => {
  it("runs the full pipeline to SUCCEEDED only after verification", async () => {
    const st = stages();
    const e = engine(st);
    const run = await e.run("r1", accumulateIntent(), async (plan) => e.approvalFor(plan, "user"));
    expect(run.state).toBe("SUCCEEDED");
    expect(run.events.map((x) => x.state)).toEqual([
      "RECEIVED",
      "VALIDATED",
      "PLANNED",
      "SIMULATED",
      "POLICY_PASSED",
      "AWAITING_AUTHORIZATION",
      "AUTHORIZED",
      "REVALIDATED",
      "SUBMITTED",
      "FINALIZED",
      "SUCCEEDED",
    ]);
    expect(st.submitted).toBe(1);
  });
  it("ends UNVERIFIED, not SUCCEEDED, when the outcome cannot be proven", async () => {
    const e = engine(
      stages({ verify: async () => ({ verdict: "unknown", details: ["no event emitted"] }) }),
    );
    const run = await e.run("r1", accumulateIntent(), async (plan) => e.approvalFor(plan, "u"));
    expect(run.state).toBe("UNVERIFIED");
    const e2 = engine(stages({ finality: async () => ({ finalized: false, blockHashes: [] }) }));
    expect(
      (await e2.run("r2", accumulateIntent(), async (p) => e2.approvalFor(p, "u"))).state,
    ).toBe("UNVERIFIED");
  });
  it("blocks invalid intents, policy failures, declined approvals and non-signing modes", async () => {
    const st = stages();
    const e = engine(st);
    expect((await e.run("a", { version: "x" }, async () => null)).state).toBe("BLOCKED");
    const ep = engine(
      stages({ policy: async () => ({ allowed: false, reasons: ["recipient not allowed"] }) }),
    );
    const r = await ep.run("b", accumulateIntent(), async (p) => ep.approvalFor(p, "u"));
    expect(r.problems).toContain("policy: recipient not allowed");
    expect((await e.run("c", accumulateIntent(), async () => null)).problems).toContain(
      "user declined",
    );
    expect(
      (
        await e.run("d", accumulateIntent({ authorization: "planning" }), async (p) =>
          e.approvalFor(p, "u"),
        )
      ).state,
    ).toBe("BLOCKED");
    expect(st.submitted).toBe(0);
  });
  it("blocks a plan that uses a protocol outside the intent or misreports spend", async () => {
    const base = stages();
    const bad = engine(
      stages({
        plan: async (i, d) => ({
          ...(await base.plan(i, d)),
          steps: [{ ...(await base.plan(i, d)).steps[0], protocol: "unknown-dex" }],
        }),
      }),
    );
    expect((await bad.run("a", accumulateIntent(), async () => null)).problems[0]).toMatch(
      /not allowed/,
    );
    const lie = engine(
      stages({
        plan: async (i, d) => ({
          ...(await base.plan(i, d)),
          material: { ...(await base.plan(i, d)).material, totalSpend: "1" },
        }),
      }),
    );
    expect((await lie.run("b", accumulateIntent(), async () => null)).problems[0]).toMatch(
      /does not match/,
    );
  });
  it("blocks when the runtime changes between approval and signing", async () => {
    const st = stages({
      live: async () => ({ network: "eip155:420420777", runtimeSpecVersion: 3003, feeTotal: 2n }),
    });
    const e = engine(st);
    const run = await e.run("r", accumulateIntent(), async (p) => e.approvalFor(p, "u"));
    expect(run.problems).toEqual(["runtime-changed"]);
    expect(st.submitted).toBe(0);
  });
  it("blocks an approval for a different plan (tampered after approval)", async () => {
    const st = stages();
    const e = engine(st);
    const run = await e.run("r", accumulateIntent(), async (p) =>
      e.approvalFor({ ...p, steps: [{ ...p.steps[0], minReceive: "0" }] }, "u"),
    );
    expect(run.problems).toContain("plan-changed");
  });
  it("prevents duplicate execution of the same run and releases on submit failure", async () => {
    const ledger = new SpendLedger();
    const st = stages();
    const e = engine(st, ledger);
    await e.run("same", accumulateIntent(), async (p) => e.approvalFor(p, "u"));
    const again = await e.run("same", accumulateIntent(), async (p) => e.approvalFor(p, "u"));
    expect(again.problems[0]).toMatch(/duplicate run/);
    expect(st.submitted).toBe(1);
    const failing = engine(
      stages({
        submit: async () => {
          throw new Error("wallet rejected");
        },
      }),
      new SpendLedger(),
    );
    const f = await failing.run("x", accumulateIntent(), async (p) => failing.approvalFor(p, "u"));
    expect(f.state).toBe("FAILED");
  });
  it("blocks when simulation fees exceed the plan limit", async () => {
    const e = engine(stages({ simulate: async () => ({ ok: true, feeTotal: 50n, notes: [] }) }));
    expect((await e.run("r", accumulateIntent(), async () => null)).problems[0]).toMatch(
      /fees exceed/,
    );
  });
});
