import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FinancialEngine,
  SpendLedger,
  validateIntent,
  type ExecutionPlan,
  type FinancialIntent,
  type PipelineStages,
} from "@seam/intents";
import { AdapterRegistry } from "@seam/protocol-adapters";
import type { SeamEvent } from "@seam/notifications";
import {
  FileLedgerStore,
  INTENT_JOB,
  JobQueue,
  LeaseLostError,
  Worker,
  intentHandler,
  scheduleIntents,
  slotKey,
  type WorkerEvent,
} from "../src/index.js";

const PAY = "eip155:420420777/erc20:0x00000000000000000000000000000000000000a1";
const BUY = "eip155:420420777/erc20:0x00000000000000000000000000000000000000b2";
const T0 = 1_800_000_000;

function intent(over: Record<string, unknown> = {}): FinancialIntent {
  const v = validateIntent({
    version: "seam.intent/v1",
    owner: {
      account: "5ExjaoAwuDG42GbnX6GQBdhNugSv59nXj2HKiUXoS7qkhFV1",
      network: "portaldot-v3-testnet",
    },
    strategyId: "dca",
    network: "eip155:420420777",
    allowedAssets: [PAY, BUY],
    allowedProtocols: ["dex"],
    objective: { kind: "accumulate", buyAsset: BUY, payAsset: PAY, amountPerExecution: "100" },
    initialCapital: "1000",
    capitalAsset: PAY,
    limits: {
      maxSpendTotal: "500",
      maxSpendPerExecution: "100",
      maxExecutionsPerDay: 2,
      maxSlippageBps: 100,
      maxFeeBps: 50,
      cooldownSeconds: 3600,
    },
    schedule: { everySeconds: 86_400 },
    authorization: "explicit-approval",
    createdAt: T0 - 10,
    expiresAt: T0 + 30 * 86_400,
    expectedOutcome: "test",
    ...over,
  });
  if (!v.ok || !v.intent) throw new Error(JSON.stringify(v.errors));
  return v.intent;
}

let dir: string;
let clock: number;
const now = () => clock;
const nowS = () => Math.floor(clock / 1000);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seam-worker-"));
  clock = T0 * 1000;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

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
            protocol: "dex",
            target: "pool",
            spendAsset: PAY,
            spendAmount: "100",
            receiveAsset: BUY,
            minReceive: "95",
            feeEstimate: "1",
            callData: "0xabcd",
          },
        ],
        material: {
          network: "eip155:420420777",
          runtimeSpecVersion: 3002,
          totalSpend: "100",
          quoteObservedAt: nowS(),
          maxFeeTotal: "5",
        },
      };
    },
    simulate: async () => ({ ok: true, feeTotal: 2n, notes: [] }),
    policy: async () => ({ allowed: true, reasons: [] }),
    live: async () => ({ network: "eip155:420420777", runtimeSpecVersion: 3002, feeTotal: 2n }),
    async submit() {
      s.submitted += 1;
      return { txHashes: [`0xtx${s.submitted}`] };
    },
    finality: async () => ({ finalized: true, blockHashes: ["0xb"] }),
    verify: async () => ({ verdict: "verified" as const, details: [] }),
    ...over,
  };
  return s;
}

function rig(st: PipelineStages, notify?: (e: SeamEvent) => void) {
  const queue = new JobQueue(join(dir, "jobs.json"), { baseBackoffMs: 1000 });
  const ledger = new SpendLedger(new FileLedgerStore(join(dir, "ledger.json")));
  const engine = new FinancialEngine({ stages: st, ledger, now: nowS });
  const handler = intentHandler(engine, async (p) => engine.approvalFor(p, "user"), notify, now);
  return { queue, ledger, engine, handler };
}

describe("JobQueue", () => {
  it("deduplicates by key, persists across restarts and claims in due order", () => {
    const path = join(dir, "q.json");
    const q = new JobQueue(path);
    expect(q.enqueue("k", "b", {}, clock + 10, clock).created).toBe(true);
    expect(q.enqueue("k", "a", {}, clock - 10, clock).created).toBe(true);
    expect(q.enqueue("k", "a", { other: 1 }, clock, clock).created).toBe(false);
    const reopened = new JobQueue(path);
    expect(reopened.list()).toHaveLength(2);
    expect(reopened.claim("w", clock, 1000)?.key).toBe("a");
    expect(reopened.claim("w", clock, 1000)).toBeUndefined(); // b not yet due
    expect(JSON.parse(readFileSync(path, "utf8")).jobs).toHaveLength(2);
  });

  it("recovers expired leases and fences out the stale holder", () => {
    const q = new JobQueue(join(dir, "q.json"));
    q.enqueue("k", "a", {}, clock, clock);
    const first = q.claim("w1", clock, 1000)!;
    expect(q.claim("w2", clock + 500, 1000)).toBeUndefined();
    const second = q.claim("w2", clock + 1001, 1000)!;
    expect(second.attempts).toBe(2);
    expect(second.lastError).toMatch(/lease expired/);
    expect(() => q.complete(first.id, first.lease!.token, clock + 1002)).toThrow(LeaseLostError);
    q.complete(second.id, second.lease!.token, clock + 1002, { ok: 1 });
    expect(q.get("a")).toMatchObject({ status: "succeeded", result: { ok: 1 } });
  });

  it("backs off exponentially, then dead-letters; non-retryable errors die at once", () => {
    const q = new JobQueue(join(dir, "q.json"), { baseBackoffMs: 1000, defaultMaxAttempts: 3 });
    q.enqueue("k", "a", {}, clock, clock);
    let j = q.claim("w", clock, 100)!;
    expect(q.fail(j.id, j.lease!.token, clock, "e1", true)).toMatchObject({
      status: "pending",
      runAt: clock + 1000,
    });
    j = q.claim("w", clock + 1000, 100)!;
    expect(q.fail(j.id, j.lease!.token, clock + 1000, "e2", true).runAt).toBe(clock + 3000);
    j = q.claim("w", clock + 3000, 100)!;
    expect(q.fail(j.id, j.lease!.token, clock + 3000, "e3", true).status).toBe("dead");
    q.enqueue("k", "b", {}, clock, clock);
    j = q.claim("w", clock + 4000, 100)!;
    expect(q.fail(j.id, j.lease!.token, clock + 4000, "bad input", false).status).toBe("dead");
    expect(q.prune(clock + 5000)).toBe(2);
  });
});

describe("FileLedgerStore", () => {
  it("keeps spend caps and idempotency across restarts", () => {
    const path = join(dir, "ledger.json");
    const i = intent();
    const l1 = new SpendLedger(new FileLedgerStore(path));
    expect(l1.reserve(i, "run-1", 100n, T0).ok).toBe(true);
    l1.commit("run-1");
    const l2 = new SpendLedger(new FileLedgerStore(path));
    expect(l2.spent("dca")).toBe(100n);
    expect(l2.reserve(i, "run-1", 100n, T0 + 10)).toMatchObject({ ok: true, duplicate: true });
    expect(l2.reserve(i, "run-2", 100n, T0 + 10)).toMatchObject({ ok: false, reason: "cooldown" });
  });
});

describe("scheduleIntents", () => {
  it("creates one job per slot and cancels pending jobs of revoked intents", () => {
    const q = new JobQueue(join(dir, "q.json"));
    const i = intent();
    expect(scheduleIntents(q, [i], clock).enqueued).toEqual([slotKey(i, 0)]);
    expect(scheduleIntents(q, [i], clock + 60_000).enqueued).toEqual([]);
    expect(scheduleIntents(q, [i], clock + 86_400_000).enqueued).toEqual([slotKey(i, 1)]);
    expect(q.get(slotKey(i, 1))?.runAt).toBe((T0 - 10 + 86_400) * 1000);
    const { cancelled } = scheduleIntents(q, [{ ...i, revoked: true }], clock + 86_400_000);
    expect(cancelled.sort()).toEqual([slotKey(i, 0), slotKey(i, 1)].sort());
    expect(
      scheduleIntents(q, [{ ...intent({ strategyId: "noschedule" }), schedule: undefined }], clock)
        .enqueued,
    ).toEqual([]);
  });
});

describe("Worker + Financial Engine", () => {
  it("executes a scheduled intent once, verifies it and notifies", async () => {
    const st = stages();
    const events: SeamEvent[] = [];
    const { queue, handler, ledger } = rig(st, (e) => events.push(e));
    scheduleIntents(queue, [intent()], clock);
    const w = new Worker({ id: "w1", queue, handlers: { [INTENT_JOB]: handler }, now });
    expect(await w.tick()).toBe(1);
    expect(await w.tick()).toBe(0);
    expect(st.submitted).toBe(1);
    expect(queue.get(slotKey(intent(), 0))).toMatchObject({
      status: "succeeded",
      result: { state: "SUCCEEDED", txHashes: ["0xtx1"] },
    });
    expect(ledger.spent("dca")).toBe(100n);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "strategy", severity: "info" });
  });

  it("never spends twice when a worker crashes after submitting", async () => {
    let releaseFinality!: () => void;
    const hang = new Promise<void>((r) => (releaseFinality = r));
    let calls = 0;
    const st = stages({
      finality: async () => {
        calls += 1;
        if (calls === 1) await hang; // worker 1 stalls after broadcasting
        return { finalized: true, blockHashes: ["0xb"] };
      },
    });
    const { queue, handler } = rig(st);
    scheduleIntents(queue, [intent()], clock);
    const evs: WorkerEvent[] = [];
    const w1 = new Worker({
      id: "w1",
      queue,
      handlers: { [INTENT_JOB]: handler },
      now,
      leaseMs: 1000,
      onEvent: (e) => evs.push(e),
    });
    const stalled = w1.tick(1);
    for (let i = 0; i < 200 && calls === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
    expect(st.submitted).toBe(1);

    clock += 5000; // lease expired
    const { handler: h2, queue: q2 } = rig(st); // a fresh process reading the same files
    const w2 = new Worker({
      id: "w2",
      queue: q2,
      handlers: { [INTENT_JOB]: h2 },
      now,
      leaseMs: 1000,
    });
    expect(await w2.tick()).toBe(1);
    expect(st.submitted).toBe(1);
    expect(q2.get(slotKey(intent(), 0))).toMatchObject({
      status: "succeeded",
      attempts: 2,
      result: { needsReconciliation: true },
    });

    releaseFinality();
    await stalled;
    expect(evs.map((e) => e.type)).toContain("lease-lost");
  });

  it("retries a run whose submission never reached the chain", async () => {
    let fail = true;
    const st = stages();
    const realSubmit = st.submit.bind(st);
    st.submit = async (p, a) => {
      if (fail) {
        fail = false;
        throw new Error("RPC unavailable");
      }
      return realSubmit(p, a);
    };
    const { queue, handler, ledger } = rig(st);
    scheduleIntents(queue, [intent()], clock);
    const w = new Worker({ id: "w", queue, handlers: { [INTENT_JOB]: handler }, now });
    await w.tick();
    expect(queue.get(slotKey(intent(), 0))).toMatchObject({
      status: "pending",
      lastError: expect.stringMatching(/RPC unavailable/),
    });
    expect(ledger.spent("dca")).toBe(0n);
    clock += 1000;
    await w.tick();
    expect(queue.get(slotKey(intent(), 0))?.status).toBe("succeeded");
    expect(st.submitted).toBe(1);
    expect(ledger.spent("dca")).toBe(100n);
  });

  it("does not retry policy blocks and stops claiming under the kill switch", async () => {
    const st = stages({ policy: async () => ({ allowed: false, reasons: ["asset not allowed"] }) });
    const { queue, handler } = rig(st);
    const registry = new AdapterRegistry();
    scheduleIntents(queue, [intent()], clock);
    const w = new Worker({
      id: "w",
      queue,
      handlers: { [INTENT_JOB]: handler },
      now,
      halted: () => registry.killSwitchEngaged,
    });
    registry.killSwitch(true, "ops", "incident");
    expect(await w.tick()).toBe(0);
    expect(queue.get(slotKey(intent(), 0))?.status).toBe("pending");
    registry.killSwitch(false, "ops", "resolved");
    expect(await w.tick()).toBe(1);
    expect(queue.get(slotKey(intent(), 0))).toMatchObject({
      status: "dead",
      lastError: "policy: asset not allowed",
    });
    expect(st.submitted).toBe(0);
  });

  it("records unverified submissions for reconciliation instead of retrying", async () => {
    const st = stages({ finality: async () => ({ finalized: false, blockHashes: [] }) });
    const events: SeamEvent[] = [];
    const { queue, handler } = rig(st, (e) => events.push(e));
    scheduleIntents(queue, [intent()], clock);
    await new Worker({ id: "w", queue, handlers: { [INTENT_JOB]: handler }, now }).tick();
    expect(queue.get(slotKey(intent(), 0))).toMatchObject({
      status: "succeeded",
      result: { state: "UNVERIFIED", needsReconciliation: true },
    });
    expect(events[0].severity).toBe("warning");
  });
});
