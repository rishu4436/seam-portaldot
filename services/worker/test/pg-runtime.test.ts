import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PgDocument, freshTestDb, testDatabaseUrl, type Db } from "@seam/db";
import {
  PaperFeed,
  SELFTEST_JOB,
  WorkerRuntime,
  initialFeedState,
  type Bar,
  type FeedState,
} from "../src/index.js";

const url = testDatabaseUrl();
const d = url ? describe : describe.skip;
const script = fileURLToPath(new URL("../scripts/run-worker.mjs", import.meta.url));

function startProc(
  schema: string,
  id: string,
  leaseMs: number,
): { p: ChildProcess; out: string[] } {
  const out: string[] = [];
  const p = spawn(process.execPath, [script], {
    env: {
      ...process.env,
      DATABASE_URL: url!,
      SEAM_DB_SCHEMA: schema,
      SEAM_WORKER_ID: id,
      SEAM_WORKER_IDLE_MS: "200",
      SEAM_WORKER_LEASE_MS: String(leaseMs),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  p.stdout!.on("data", (b) => out.push(String(b)));
  p.stderr!.on("data", (b) => out.push(String(b)));
  return { p, out };
}
const until = async (f: () => Promise<boolean>, ms = 20_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("timed out");
};

d("worker runtime on a real Postgres", () => {
  let db: Db & { schema: string };
  beforeAll(async () => {
    db = await freshTestDb(url!, "w");
  });
  afterAll(async () => {
    await db?.close();
  });

  it("two concurrent workers: every job runs exactly once (no duplicate execution)", async () => {
    const a = new WorkerRuntime({ db, workerId: "wa", idleMs: 100 });
    const b = new WorkerRuntime({ db, workerId: "wb", idleMs: 100 });
    for (let i = 0; i < 20; i += 1)
      await a.queue.enqueue(SELFTEST_JOB, `dup-${i}`, { workMs: 50 }, 0, Date.now());
    await Promise.all([a.start(), b.start()]);
    await until(async () => (await a.queue.counts()).succeeded === 20);
    await Promise.all([a.stop(), b.stop()]);
    expect(await a.claims.count("dup-")).toBe(20);
    const jobs = (await a.queue.list("succeeded")).filter((j) => j.key.startsWith("dup-"));
    expect(jobs.every((j) => j.attempts === 1)).toBe(true);
    expect(a.status.jobsProcessed + b.status.jobsProcessed).toBe(20);
    expect(a.status.jobsProcessed).toBeGreaterThan(0);
    expect(b.status.jobsProcessed).toBeGreaterThan(0);
  }, 30_000);

  it("a hung indexer never blocks the job loop and is abandoned after its timeout", async () => {
    let ticks = 0;
    const rt = new WorkerRuntime({
      db,
      workerId: "hung-ix",
      idleMs: 100,
      indexerIntervalMs: 60_000,
      indexerTimeoutMs: 300,
      customIndexers: [
        {
          stream: "hangs-forever",
          create: () => ({
            tick: () => {
              ticks += 1;
              return new Promise<{ caughtUp: boolean }>(() => {});
            },
          }),
        },
      ],
    });
    for (let i = 0; i < 5; i += 1)
      await rt.queue.enqueue(SELFTEST_JOB, `hung-${i}`, { workMs: 10 }, 0, Date.now());
    await rt.start();
    try {
      await until(async () => rt.status.jobsProcessed === 5, 10_000);
      await until(
        async () => /timed out/.test(rt.status.indexers["hangs-forever"]?.lastError ?? ""),
        5_000,
      );
    } finally {
      await rt.stop();
    }
    expect(ticks).toBeGreaterThanOrEqual(1);
  }, 20_000);

  it("periodic task: a Postgres-backed paper feed delivers bars to sessions and resumes forward-only after restart", async () => {
    let clock = 1_800_000_000; // seconds, bar-aligned to 60
    const prices = [1.0, 1.02, 0.99, 1.01, 1.03, 1.0];
    let k = 0;
    const got: Bar[] = [];
    const sink = {
      paperSessionsForFeed: () => [{ id: "s1" }],
      paperBar: (_f: string, _s: string, bar: Bar) => got.push(bar),
    };
    const makeFeed = async () => {
      const doc = await PgDocument.open<FeedState>(db, "paper-feed:test", initialFeedState);
      const feed = new PaperFeed({
        feed: "seam-worker",
        barSeconds: 60,
        doc,
        sink,
        now: () => clock,
        sample: async () => ({ t: clock, price: prices[k++ % prices.length]!, source: "test" }),
      });
      return { doc, feed };
    };
    const run = async (p: Awaited<ReturnType<typeof makeFeed>>, ticks: number) => {
      const rt = new WorkerRuntime({
        db,
        workerId: "paper",
        idleMs: 50,
        tasks: [
          {
            name: "paper",
            intervalMs: 10,
            run: async () => {
              const r = await p.feed.tick();
              await p.doc.flush();
              clock += 60;
              return r.emitted.length;
            },
          },
        ],
      });
      await rt.start();
      await until(async () => (rt.status.tasks.paper?.runs ?? 0) >= ticks, 10_000);
      await rt.stop();
      return rt;
    };
    const first = await run(await makeFeed(), 3);
    expect(first.status.tasks.paper?.lastError).toBeUndefined();
    const afterFirst = got.length;
    expect(afterFirst).toBeGreaterThanOrEqual(2);
    // "restart": a new process reopens the persisted state and continues strictly forward
    await run(await makeFeed(), 3);
    expect(got.length).toBeGreaterThan(afterFirst);
    const ts = got.map((b) => b.t);
    expect(ts).toEqual([...new Set(ts)].sort((a, b) => a - b));
    const persisted = (
      await PgDocument.open<FeedState>(db, "paper-feed:test", initialFeedState)
    ).get();
    expect(persisted.lastEmittedT).toBe(ts.at(-1));
    expect(persisted.stats.deliveries).toBe(got.length);
  }, 30_000);

  it("SIGKILL mid-job: lease expires, a new process recovers the job, the effect is not executed twice", async () => {
    const rt = new WorkerRuntime({ db, workerId: "seed" });
    await rt.queue.enqueue(SELFTEST_JOB, "crash-1", { workMs: 30_000 }, 0, Date.now());
    const first = startProc(db.schema, "proc-1", 2_000);
    await until(async () => (await rt.queue.get("crash-1"))?.status === "running");
    expect((await rt.queue.get("crash-1"))!.lease!.owner).toBe("proc-1");
    expect(await rt.claims.get("crash-1")).toMatchObject({ owner: "proc-1" });
    first.p.kill("SIGKILL");
    await new Promise((r) => first.p.once("exit", r));
    const second = startProc(db.schema, "proc-2", 2_000);
    try {
      await until(async () => (await rt.queue.get("crash-1"))?.status === "succeeded", 25_000);
    } finally {
      second.p.kill("SIGTERM");
      await new Promise((r) => second.p.once("exit", r));
    }
    const job = (await rt.queue.get("crash-1"))!;
    expect(job.attempts).toBe(2);
    expect(job.lastError).toMatch(/lease expired/);
    expect(job.result).toMatchObject({ needsReconciliation: true });
    expect(await rt.claims.count("crash-1")).toBe(1);
    expect(second.out.join("")).toMatch(/claimed crash-1 attempt 2/);
  }, 60_000);

  it("graceful SIGTERM restart keeps pending work and finishes it", async () => {
    const rt = new WorkerRuntime({ db, workerId: "seed2" });
    const w = startProc(db.schema, "proc-3", 5_000);
    await until(async () => w.out.join("").includes("started"));
    w.p.kill("SIGTERM");
    await new Promise((r) => w.p.once("exit", r));
    await rt.queue.enqueue(SELFTEST_JOB, "after-restart", { workMs: 10 }, 0, Date.now());
    const w2 = startProc(db.schema, "proc-4", 5_000);
    try {
      await until(async () => (await rt.queue.get("after-restart"))?.status === "succeeded");
    } finally {
      w2.p.kill("SIGTERM");
      await new Promise((r) => w2.p.once("exit", r));
    }
    expect((await rt.queue.get("after-restart"))!.attempts).toBe(1);
  }, 30_000);
});
