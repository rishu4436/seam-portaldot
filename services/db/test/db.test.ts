import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SpendLedger, type FinancialIntent } from "@seam/intents";
import {
  ChainEventStore,
  CursorMovedError,
  DocumentConflictError,
  ExecutionClaims,
  MIGRATIONS,
  PgDocument,
  PgIdentityStore,
  PgIntentStore,
  PgJobQueue,
  PgLedgerStore,
  PgMemoryStore,
  WorkerHeartbeats,
  freshTestDb,
  migrate,
  safeLabel,
  testDatabaseUrl,
  type Db,
} from "../src/index.js";

const url = testDatabaseUrl();
const d = url ? describe : describe.skip;
if (!url) console.warn("SEAM_TEST_DATABASE_URL not set: Postgres tests skipped");

d("@seam/db on a real Postgres", () => {
  let db: Db & { schema: string };
  beforeAll(async () => {
    db = await freshTestDb(url!);
  });
  afterAll(async () => {
    await db?.close();
  });

  it("migrations are recorded and idempotent, also when run concurrently", async () => {
    const again = await Promise.all([migrate(db), migrate(db), migrate(db)]);
    expect(again.flat()).toEqual([]);
    const r = await db.query<{ id: number }>("SELECT id FROM seam_schema_migrations ORDER BY id");
    expect(r.rows.map((x) => x.id)).toEqual(MIGRATIONS.map((m) => m.id));
  });

  it("safeLabel never exposes credentials", () => {
    expect(safeLabel("postgres://user:secret@db.example.com:5432/seam?sslmode=require")).toBe(
      "db.example.com:5432/seam",
    );
  });

  it("sign-in nonces are single use, address bound and expire", async () => {
    const s = new PgIdentityStore(db);
    await s.issueNonce("n1", "addrA", 2_000);
    await expect(s.issueNonce("n1", "addrA", 2_000)).rejects.toThrow(/collision/);
    expect(await s.consumeNonce("n1", "addrB", 1_000)).toBe("unknown");
    const both = await Promise.all([
      s.consumeNonce("n1", "addrA", 1_000),
      s.consumeNonce("n1", "addrA", 1_000),
    ]);
    expect(both.sort()).toEqual(["ok", "reused"]);
    await s.issueNonce("n2", "addrA", 2_000);
    expect(await s.consumeNonce("n2", "addrA", 2_000)).toBe("unknown");
    expect(await s.pruneNonces(3_000)).toBe(2);
  });

  it("sessions persist, expire and revoke; users are upserted", async () => {
    const s = new PgIdentityStore(db);
    await s.recordSession({
      sid: "s1",
      userId: "u1",
      scope: "signed-in",
      issuedAt: 10,
      expiresAt: 100,
    });
    await s.recordSession({
      sid: "s2",
      userId: "u1",
      scope: "signed-in",
      issuedAt: 20,
      expiresAt: 100,
    });
    expect(await s.sessionActive("s1", 50)).toBe(true);
    expect(await s.sessionActive("s1", 100)).toBe(false);
    expect(await s.sessionActive("nope", 50)).toBe(false);
    await s.revokeSession("s1", 60);
    expect(await s.sessionActive("s1", 61)).toBe(false);
    expect(await s.sessionActive("s2", 61)).toBe(true);
    expect(await s.revokeAllForUser("u1", 70)).toBe(1);
    expect(await s.sessionActive("s2", 71)).toBe(false);
    expect(await s.user("u1")).toEqual({ id: "u1", createdAt: 10, lastSeenAt: 20 });
  });

  it("intents are isolated per user", async () => {
    const s = new PgIntentStore<{ x: number }>(db);
    await s.put({ id: "i1", userId: "u1", digest: "d1", intent: { x: 1 }, createdAt: 1 });
    await s.put({ id: "i1", userId: "u2", digest: "d2", intent: { x: 2 }, createdAt: 2 });
    expect((await s.list("u1")).map((x) => x.intent)).toEqual([{ x: 1 }]);
    expect(await s.get("u2", "i1")).toMatchObject({ digest: "d2", intent: { x: 2 } });
    expect(await s.get("u3", "i1")).toBeUndefined();
    expect((await s.all()).length).toBe(2);
  });

  it("agent memory round-trips and deletes", async () => {
    const m = new PgMemoryStore<{ prefs: string[] }>(db, () => 5);
    await m.put("u1", { prefs: ["low risk"] });
    expect(await m.get("u1")).toEqual({ prefs: ["low risk"] });
    await m.delete("u1");
    expect(await m.get("u1")).toBeUndefined();
  });

  it("spend ledger survives a restart and keeps caps and idempotency", async () => {
    const intent = {
      strategyId: "st1",
      revoked: false,
      expiresAt: 10_000,
      limits: {
        maxSpendPerExecution: "100",
        maxSpendTotal: "150",
        maxExecutionsPerDay: 5,
        cooldownSeconds: 0,
      },
    } as unknown as FinancialIntent;
    const a = await PgLedgerStore.open(db);
    const la = new SpendLedger(a);
    expect(la.reserve(intent, "run-1", 100n, 1).ok).toBe(true);
    la.commit("run-1");
    await a.flush();
    // "restart": a new process hydrates from Postgres
    const b = await PgLedgerStore.open(db);
    const lb = new SpendLedger(b);
    expect(lb.spent("st1")).toBe(100n);
    const dup = lb.reserve(intent, "run-1", 100n, 2);
    expect(dup.ok && dup.duplicate).toBe(true);
    expect(lb.reserve(intent, "run-2", 100n, 3)).toMatchObject({ ok: false, reason: "total-cap" });
    const r = await db.query<{ status: string; amount: string }>(
      "SELECT status, amount::text AS amount FROM seam_spend_ledger WHERE idempotency_key = 'run-1'",
    );
    expect(r.rows[0]).toEqual({ status: "committed", amount: "100" });
  });

  it("documents use optimistic versions: a stale writer is refused", async () => {
    const a = await PgDocument.open(
      db,
      "orders",
      () => ({ n: 0n }),
      (raw) => ({ n: BigInt((raw as { n: string }).n) }),
    );
    a.update((x) => {
      x.n = 5n;
    });
    await a.flush();
    const b = await PgDocument.open(
      db,
      "orders",
      () => ({ n: 0n }),
      (raw) => ({ n: BigInt((raw as { n: string }).n) }),
    );
    expect(b.get().n).toBe(5n);
    b.update((x) => {
      x.n = 6n;
    });
    await b.flush();
    a.update((x) => {
      x.n = 7n;
    });
    await expect(a.flush()).rejects.toBeInstanceOf(DocumentConflictError);
    expect(() => a.get()).toThrow(DocumentConflictError);
    const c = await PgDocument.open(
      db,
      "orders",
      () => ({ n: 0n }),
      (raw) => ({ n: BigInt((raw as { n: string }).n) }),
    );
    expect(c.get().n).toBe(6n);
  });

  it("execution claims: exactly one winner among concurrent claimers", async () => {
    const c = new ExecutionClaims(db, () => 9);
    const wins = await Promise.all(
      Array.from({ length: 8 }, (_, i) => c.claim("effect-1", `w${i}`, "job-1")),
    );
    expect(wins.filter(Boolean)).toHaveLength(1);
    await c.record("effect-1", { tx: "0xabc", n: 1n });
    expect(await c.get("effect-1")).toMatchObject({
      claimedAt: 9,
      outcome: { tx: "0xabc", n: "1" },
    });
  });

  it("job queue: dedupe, SKIP LOCKED claims, fencing, backoff, dead letter, crash recovery", async () => {
    const q = new PgJobQueue(db, { baseBackoffMs: 1_000, defaultMaxAttempts: 2 });
    expect((await q.enqueue("k", "job-a", { a: 1 }, 100, 0)).created).toBe(true);
    expect((await q.enqueue("k", "job-a", { a: 2 }, 100, 0)).created).toBe(false);
    await q.enqueue("k", "job-b", {}, 100, 0);
    expect(await q.nextDueAt()).toBe(100);
    expect(await q.claim("w1", 50, 1_000)).toBeUndefined();
    // 6 concurrent claimers, 2 jobs: each job is claimed exactly once
    const claims = (
      await Promise.all(Array.from({ length: 6 }, (_, i) => q.claim(`w${i}`, 200, 1_000)))
    ).filter(Boolean);
    expect(claims.map((j) => j!.key).sort()).toEqual(["job-a", "job-b"]);
    const a = claims.find((j) => j!.key === "job-a")!;
    const b = claims.find((j) => j!.key === "job-b")!;
    await q.heartbeat(a.id, a.lease!.token, 300, 1_000);
    await q.complete(a.id, a.lease!.token, 400, { ok: 1 });
    await expect(q.complete(a.id, a.lease!.token, 401)).rejects.toThrow(/no longer held/);
    // job-b's worker "crashes": its lease expires and another worker recovers the job
    const rec = await q.claim("w9", 1_300, 1_000);
    expect(rec).toMatchObject({
      key: "job-b",
      attempts: 2,
      lastError: expect.stringMatching(/lease expired/),
    });
    await expect(q.complete(b.id, b.lease!.token, 1_301)).rejects.toThrow(/no longer held/);
    const dead = await q.fail(rec!.id, rec!.lease!.token, 1_400, "boom", true);
    expect(dead.status).toBe("dead");
    await q.enqueue("k", "job-c", {}, 0, 0, 3);
    const c1 = (await q.claim("w1", 2_000, 1_000))!;
    const retry = await q.fail(c1.id, c1.lease!.token, 2_000, "flaky", true);
    expect(retry).toMatchObject({ status: "pending", runAt: 3_000 });
    expect(await q.cancel("job-c", 2_100)).toBe(true);
    expect(await q.counts()).toEqual({
      pending: 0,
      running: 0,
      succeeded: 1,
      dead: 1,
      cancelled: 1,
    });
    expect(await q.prune(10_000)).toBe(3);
  });

  it("worker heartbeats upsert", async () => {
    const h = new WorkerHeartbeats(db);
    await h.beat("w1", 1, 2, { ticks: 1 });
    await h.beat("w1", 1, 3, { ticks: 2 });
    expect(await h.list()).toEqual([
      { workerId: "w1", startedAt: 1, lastBeat: 3, info: { ticks: 2 } },
    ]);
  });

  it("chain events: atomic finalized commit, idempotent keys, cursor fencing, orphaned provisionals", async () => {
    const s = new ChainEventStore(db, () => 1);
    const ev = (n: number, h: string, i = 0) => ({
      chainId: "420420777",
      blockNumber: n,
      blockHash: h,
      txHash: `0x${n}`,
      logIndex: i,
      topics: ["0xt"],
      data: "0x",
    });
    await s.recordProvisional("credit", [ev(11, "0xAA"), ev(12, "0xBB")]);
    expect(await s.commitFinalized("credit", undefined, { finalizedBlock: 10 }, [])).toBe(0);
    // block 12 reorged: finality picked 0xCC
    const n = await s.commitFinalized(
      "credit",
      { finalizedBlock: 10 },
      { finalizedBlock: 12, finalizedHash: "0xcc" },
      [ev(11, "0xaa"), ev(12, "0xcc")],
    );
    expect(n).toBe(2);
    expect((await s.events("credit", "orphaned")).map((e) => e.blockHash)).toEqual(["0xbb"]);
    expect((await s.events("credit", "finalized")).map((e) => e.blockHash)).toEqual([
      "0xaa",
      "0xcc",
    ]);
    // a second indexer that started from the old cursor cannot double-advance
    await expect(
      s.commitFinalized("credit", { finalizedBlock: 10 }, { finalizedBlock: 12 }, [ev(11, "0xaa")]),
    ).rejects.toBeInstanceOf(CursorMovedError);
    // out-of-range events are rejected and the transaction rolls back
    await expect(
      s.commitFinalized("credit", { finalizedBlock: 12 }, { finalizedBlock: 13 }, [ev(20, "0xdd")]),
    ).rejects.toThrow(/outside/);
    expect(await s.cursor("credit")).toEqual({ finalizedBlock: 12, finalizedHash: "0xcc" });
  });
});
