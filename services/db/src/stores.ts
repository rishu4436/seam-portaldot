/**
 * Postgres-backed stores for the API and worker. Every user-scoped read and write is filtered by
 * user id (multi-user isolation). JSON bodies keep bigints as decimal strings.
 */
import type { LedgerStore, SpendRecord } from "@seam/intents";
import { num, type Db } from "./pool.js";

const replacer = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
export const toJson = (v: unknown): string => JSON.stringify(v, replacer);

/* ---------------- identity: users, sign-in nonces, sessions ---------------- */

export class PgIdentityStore {
  constructor(private readonly db: Db) {}

  async issueNonce(nonce: string, address: string, expiresAt: number): Promise<void> {
    const r = await this.db.query(
      "INSERT INTO seam_auth_nonces (nonce, address, expires_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
      [nonce, address, expiresAt],
    );
    if (r.rowCount !== 1) throw new Error("nonce collision");
  }

  /** Atomic single-use consume: one UPDATE decides, so two concurrent verifies cannot both win. */
  async consumeNonce(
    nonce: string,
    address: string,
    now: number,
  ): Promise<"ok" | "unknown" | "reused"> {
    const r = await this.db.query(
      "UPDATE seam_auth_nonces SET used_at = $3 WHERE nonce = $1 AND address = $2 AND expires_at > $3 AND used_at IS NULL",
      [nonce, address, now],
    );
    if (r.rowCount === 1) return "ok";
    const row = await this.db.query<{
      used_at: string | null;
      address: string;
      expires_at: string;
    }>("SELECT used_at, address, expires_at FROM seam_auth_nonces WHERE nonce = $1", [nonce]);
    const x = row.rows[0];
    if (!x || x.address !== address || num(x.expires_at) <= now) return "unknown";
    return "reused";
  }

  async pruneNonces(now: number): Promise<number> {
    return (await this.db.query("DELETE FROM seam_auth_nonces WHERE expires_at <= $1", [now]))
      .rowCount;
  }

  async recordSession(s: {
    sid: string;
    userId: string;
    scope: string;
    issuedAt: number;
    expiresAt: number;
  }): Promise<void> {
    await this.db.tx(async (c) => {
      await c.query(
        "INSERT INTO seam_users (id, created_at, last_seen_at) VALUES ($1,$2,$2) ON CONFLICT (id) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at",
        [s.userId, s.issuedAt],
      );
      await c.query(
        "INSERT INTO seam_sessions (sid, user_id, scope, issued_at, expires_at) VALUES ($1,$2,$3,$4,$5)",
        [s.sid, s.userId, s.scope, s.issuedAt, s.expiresAt],
      );
    });
  }

  /** A session is live only if it was recorded here, is unexpired and not revoked (fail closed). */
  async sessionActive(sid: string, now: number): Promise<boolean> {
    const r = await this.db.query(
      "SELECT 1 FROM seam_sessions WHERE sid = $1 AND revoked_at IS NULL AND expires_at > $2",
      [sid, now],
    );
    return r.rowCount === 1;
  }

  async revokeSession(sid: string, now: number): Promise<void> {
    await this.db.query(
      "UPDATE seam_sessions SET revoked_at = $2 WHERE sid = $1 AND revoked_at IS NULL",
      [sid, now],
    );
  }

  async revokeAllForUser(userId: string, now: number): Promise<number> {
    return (
      await this.db.query(
        "UPDATE seam_sessions SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL",
        [userId, now],
      )
    ).rowCount;
  }

  async user(
    id: string,
  ): Promise<{ id: string; createdAt: number; lastSeenAt: number } | undefined> {
    const r = await this.db.query<{ id: string; created_at: string; last_seen_at: string }>(
      "SELECT id, created_at, last_seen_at FROM seam_users WHERE id = $1",
      [id],
    );
    const x = r.rows[0];
    return x && { id: x.id, createdAt: num(x.created_at), lastSeenAt: num(x.last_seen_at) };
  }
}

/* ---------------- intents ---------------- */

export interface StoredIntentRow<I = unknown> {
  id: string;
  userId: string;
  digest: string;
  intent: I;
  createdAt: number;
}

export class PgIntentStore<I = unknown> {
  constructor(private readonly db: Db) {}
  async put(i: StoredIntentRow<I>): Promise<void> {
    await this.db.query(
      `INSERT INTO seam_intents (user_id, id, digest, body, created_at) VALUES ($1,$2,$3,$4::jsonb,$5)
       ON CONFLICT (user_id, id) DO UPDATE SET digest = EXCLUDED.digest, body = EXCLUDED.body`,
      [i.userId, i.id, i.digest, toJson(i.intent), i.createdAt],
    );
  }
  async list(userId: string): Promise<StoredIntentRow<I>[]> {
    const r = await this.db.query<{
      id: string;
      user_id: string;
      digest: string;
      body: I;
      created_at: string;
    }>(
      "SELECT id, user_id, digest, body, created_at FROM seam_intents WHERE user_id = $1 ORDER BY created_at, id",
      [userId],
    );
    return r.rows.map((x) => ({
      id: x.id,
      userId: x.user_id,
      digest: x.digest,
      intent: x.body,
      createdAt: num(x.created_at),
    }));
  }
  async get(userId: string, id: string): Promise<StoredIntentRow<I> | undefined> {
    return (await this.list(userId)).find((x) => x.id === id);
  }
  /** Every intent (worker scheduler input). */
  async all(): Promise<StoredIntentRow<I>[]> {
    const r = await this.db.query<{
      id: string;
      user_id: string;
      digest: string;
      body: I;
      created_at: string;
    }>("SELECT id, user_id, digest, body, created_at FROM seam_intents ORDER BY created_at, id");
    return r.rows.map((x) => ({
      id: x.id,
      userId: x.user_id,
      digest: x.digest,
      intent: x.body,
      createdAt: num(x.created_at),
    }));
  }
}

/* ---------------- agent memory (matches @seam/agent MemoryStore) ---------------- */

export class PgMemoryStore<R = unknown> {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}
  async get(user: string): Promise<R | undefined> {
    const r = await this.db.query<{ record: R }>(
      "SELECT record FROM seam_agent_memory WHERE user_id = $1",
      [user],
    );
    return r.rows[0]?.record;
  }
  async put(user: string, rec: R): Promise<void> {
    await this.db.query(
      `INSERT INTO seam_agent_memory (user_id, record, updated_at) VALUES ($1,$2::jsonb,$3)
       ON CONFLICT (user_id) DO UPDATE SET record = EXCLUDED.record, updated_at = EXCLUDED.updated_at`,
      [user, toJson(rec), this.now()],
    );
  }
  async delete(user: string): Promise<void> {
    await this.db.query("DELETE FROM seam_agent_memory WHERE user_id = $1", [user]);
  }
}

/* ---------------- spend ledger (sync LedgerStore over a hydrated cache) ---------------- */

/**
 * The Financial Engine's ledger interface is synchronous. This store keeps an in-process copy
 * hydrated from Postgres, applies writes to it immediately and persists them in order. Callers
 * MUST `await flush()` before acknowledging work (the worker does this before completing a job),
 * and `reload()` before a run so caps reflect writes from other processes. A failed write poisons
 * the store: every later call throws until reload, so caps never run on unpersisted state.
 */
export class PgLedgerStore implements LedgerStore {
  private cache = new Map<string, SpendRecord>();
  private chain: Promise<void> = Promise.resolve();
  private poisoned: Error | undefined;

  private constructor(
    private readonly db: Db,
    private readonly now: () => number,
  ) {}

  static async open(db: Db, now: () => number = Date.now): Promise<PgLedgerStore> {
    const s = new PgLedgerStore(db, now);
    await s.reload();
    return s;
  }

  async reload(): Promise<void> {
    await this.chain;
    const r = await this.db.query<{
      idempotency_key: string;
      strategy_id: string;
      amount: string;
      at: string;
      status: SpendRecord["status"];
    }>(
      "SELECT idempotency_key, strategy_id, amount::text AS amount, at, status FROM seam_spend_ledger",
    );
    this.cache = new Map(
      r.rows.map((x) => [
        x.idempotency_key,
        {
          idempotencyKey: x.idempotency_key,
          strategyId: x.strategy_id,
          amount: BigInt(x.amount),
          at: num(x.at),
          status: x.status,
        },
      ]),
    );
    this.poisoned = undefined;
  }

  private check() {
    if (this.poisoned) throw new Error(`ledger store unavailable: ${this.poisoned.message}`);
  }

  get(key: string): SpendRecord | undefined {
    this.check();
    const r = this.cache.get(key);
    return r && { ...r };
  }

  put(record: SpendRecord): void {
    this.check();
    const rec = { ...record };
    this.cache.set(rec.idempotencyKey, rec);
    this.chain = this.chain.then(async () => {
      if (this.poisoned) return;
      try {
        await this.db.query(
          `INSERT INTO seam_spend_ledger (idempotency_key, strategy_id, amount, at, status, updated_at)
           VALUES ($1,$2,$3::numeric,$4,$5,$6)
           ON CONFLICT (idempotency_key) DO UPDATE SET status = EXCLUDED.status, updated_at = EXCLUDED.updated_at
           WHERE seam_spend_ledger.strategy_id = EXCLUDED.strategy_id AND seam_spend_ledger.amount = EXCLUDED.amount`,
          [
            rec.idempotencyKey,
            rec.strategyId,
            rec.amount.toString(),
            rec.at,
            rec.status,
            this.now(),
          ],
        );
      } catch (e) {
        this.poisoned = e as Error;
      }
    });
  }

  forStrategy(strategyId: string): SpendRecord[] {
    this.check();
    return [...this.cache.values()]
      .filter((r) => r.strategyId === strategyId)
      .map((r) => ({ ...r }));
  }

  /** Wait until every write so far is durable; throws if one failed. */
  async flush(): Promise<void> {
    await this.chain;
    this.check();
  }
}

/* ---------------- named documents (sync JsonDocument-compatible) ---------------- */

export class DocumentConflictError extends Error {
  constructor(name: string) {
    super(`document ${name} was changed by another writer`);
    this.name = "DocumentConflictError";
  }
}

/**
 * Drop-in for the worker's file JsonDocument (`get` / `update`), stored as one versioned jsonb row.
 * Writes are optimistic (version check), so two processes cannot silently overwrite each other:
 * the loser is poisoned and must reopen. `await flush()` before acknowledging work.
 */
export class PgDocument<T> {
  private chain: Promise<void> = Promise.resolve();
  private poisoned: Error | undefined;

  private constructor(
    private readonly db: Db,
    readonly name: string,
    private value: T,
    private version: number,
    private readonly now: () => number,
  ) {}

  static async open<T>(
    db: Db,
    name: string,
    initial: () => T,
    revive: (raw: unknown) => T = (raw) => raw as T,
    now: () => number = Date.now,
  ): Promise<PgDocument<T>> {
    const r = await db.query<{ body: unknown; version: string }>(
      "SELECT body, version FROM seam_documents WHERE name = $1",
      [name],
    );
    const row = r.rows[0];
    return row
      ? new PgDocument(db, name, revive(row.body), num(row.version), now)
      : new PgDocument(db, name, initial(), 0, now);
  }

  get(): T {
    if (this.poisoned) throw this.poisoned;
    return this.value;
  }

  update<R>(change: (doc: T) => R): R {
    if (this.poisoned) throw this.poisoned;
    const result = change(this.value);
    const body = toJson(this.value);
    const expected = this.version;
    this.version += 1;
    const next = this.version;
    this.chain = this.chain.then(async () => {
      if (this.poisoned) return;
      try {
        const r =
          expected === 0
            ? await this.db.query(
                "INSERT INTO seam_documents (name, body, version, updated_at) VALUES ($1,$2::jsonb,$3,$4) ON CONFLICT (name) DO NOTHING",
                [this.name, body, next, this.now()],
              )
            : await this.db.query(
                "UPDATE seam_documents SET body = $2::jsonb, version = $3, updated_at = $4 WHERE name = $1 AND version = $5",
                [this.name, body, next, this.now(), expected],
              );
        if (r.rowCount !== 1) this.poisoned = new DocumentConflictError(this.name);
      } catch (e) {
        this.poisoned = e as Error;
      }
    });
    return result;
  }

  async flush(): Promise<void> {
    await this.chain;
    if (this.poisoned) throw this.poisoned;
  }
}

/* ---------------- execution claims: durable duplicate-execution gate ---------------- */

export class ExecutionClaims {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Claim the right to perform a side effect once. Returns true for exactly one caller per key,
   * across processes and restarts; everyone else must reconcile instead of executing.
   */
  async claim(effectKey: string, owner: string, jobKey?: string): Promise<boolean> {
    const r = await this.db.query(
      "INSERT INTO seam_execution_claims (effect_key, job_key, owner, claimed_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING",
      [effectKey, jobKey ?? null, owner, this.now()],
    );
    return r.rowCount === 1;
  }

  async record(effectKey: string, outcome: unknown): Promise<void> {
    await this.db.query(
      "UPDATE seam_execution_claims SET outcome = $2::jsonb WHERE effect_key = $1",
      [effectKey, toJson(outcome)],
    );
  }

  /** Give up a claim whose effect provably did not happen (e.g. failed before submission). */
  async release(effectKey: string): Promise<void> {
    await this.db.query("DELETE FROM seam_execution_claims WHERE effect_key = $1", [effectKey]);
  }

  async count(prefix = ""): Promise<number> {
    const r = await this.db.query<{ n: string }>(
      "SELECT count(*) AS n FROM seam_execution_claims WHERE starts_with(effect_key, $1)",
      [prefix],
    );
    return num(r.rows[0]?.n ?? 0);
  }

  async get(
    effectKey: string,
  ): Promise<{ owner: string; claimedAt: number; outcome: unknown } | undefined> {
    const r = await this.db.query<{ owner: string; claimed_at: string; outcome: unknown }>(
      "SELECT owner, claimed_at, outcome FROM seam_execution_claims WHERE effect_key = $1",
      [effectKey],
    );
    const x = r.rows[0];
    return x && { owner: x.owner, claimedAt: num(x.claimed_at), outcome: x.outcome };
  }
}

/* ---------------- worker heartbeats ---------------- */

export class WorkerHeartbeats {
  constructor(private readonly db: Db) {}
  async beat(workerId: string, startedAt: number, now: number, info: unknown): Promise<void> {
    await this.db.query(
      `INSERT INTO seam_worker_heartbeats (worker_id, started_at, last_beat, info) VALUES ($1,$2,$3,$4::jsonb)
       ON CONFLICT (worker_id) DO UPDATE SET last_beat = EXCLUDED.last_beat, info = EXCLUDED.info`,
      [workerId, startedAt, now, toJson(info)],
    );
  }
  async list(): Promise<
    { workerId: string; startedAt: number; lastBeat: number; info: unknown }[]
  > {
    const r = await this.db.query<{
      worker_id: string;
      started_at: string;
      last_beat: string;
      info: unknown;
    }>(
      "SELECT worker_id, started_at, last_beat, info FROM seam_worker_heartbeats ORDER BY last_beat DESC LIMIT 50",
    );
    return r.rows.map((x) => ({
      workerId: x.worker_id,
      startedAt: num(x.started_at),
      lastBeat: num(x.last_beat),
      info: x.info,
    }));
  }
}
