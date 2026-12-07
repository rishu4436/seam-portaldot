/**
 * Postgres job queue with the same semantics as the worker's file queue, safe for many workers:
 * enqueue is deduplicated by a unique key, claim uses FOR UPDATE SKIP LOCKED so two workers can
 * never claim the same job, and every finishing write is fenced by the lease token, so a worker
 * whose lease expired (crashed or stalled) cannot overwrite the run that recovered its job.
 */
import { randomUUID } from "node:crypto";
import { num, type Db } from "./pool.js";
import { toJson } from "./stores.js";

export type PgJobStatus = "pending" | "running" | "succeeded" | "dead" | "cancelled";

export interface PgJob<P = unknown> {
  id: string;
  key: string;
  kind: string;
  payload: P;
  status: PgJobStatus;
  runAt: number;
  attempts: number;
  maxAttempts: number;
  lease?: { owner: string; token: string; until: number };
  lastError?: string;
  result?: unknown;
  createdAt: number;
  updatedAt: number;
}

export class PgLeaseLostError extends Error {
  constructor(id: string) {
    super(`lease on job ${id} is no longer held`);
    this.name = "LeaseLostError";
  }
}

interface JobRow {
  id: string;
  key: string;
  kind: string;
  payload: unknown;
  status: PgJobStatus;
  run_at: string;
  attempts: number;
  max_attempts: number;
  lease_owner: string | null;
  lease_token: string | null;
  lease_until: string | null;
  last_error: string | null;
  result: unknown;
  created_at: string;
  updated_at: string;
}

function toJob(r: JobRow): PgJob {
  return {
    id: r.id,
    key: r.key,
    kind: r.kind,
    payload: r.payload,
    status: r.status,
    runAt: num(r.run_at),
    attempts: r.attempts,
    maxAttempts: r.max_attempts,
    ...(r.lease_token
      ? { lease: { owner: r.lease_owner!, token: r.lease_token, until: num(r.lease_until) } }
      : {}),
    ...(r.last_error !== null ? { lastError: r.last_error } : {}),
    ...(r.result !== null ? { result: r.result } : {}),
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
  };
}

export interface PgQueueOptions {
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  defaultMaxAttempts?: number;
}

export class PgJobQueue {
  private readonly base: number;
  private readonly max: number;
  private readonly attempts: number;

  constructor(
    private readonly db: Db,
    o: PgQueueOptions = {},
  ) {
    this.base = o.baseBackoffMs ?? 5_000;
    this.max = o.maxBackoffMs ?? 15 * 60_000;
    this.attempts = o.defaultMaxAttempts ?? 5;
  }

  async enqueue<P>(
    kind: string,
    key: string,
    payload: P,
    runAt: number,
    now: number,
    maxAttempts = this.attempts,
  ): Promise<{ job: PgJob<P>; created: boolean }> {
    const ins = await this.db.query<JobRow>(
      `INSERT INTO seam_jobs (id, key, kind, payload, status, run_at, attempts, max_attempts, created_at, updated_at)
       VALUES ($1,$2,$3,$4::jsonb,'pending',$5,0,$6,$7,$7) ON CONFLICT (key) DO NOTHING RETURNING *`,
      [randomUUID(), key, kind, toJson(payload), runAt, maxAttempts, now],
    );
    if (ins.rows[0]) return { job: toJob(ins.rows[0]) as PgJob<P>, created: true };
    return { job: (await this.get(key)) as PgJob<P>, created: false };
  }

  /** Claim the earliest due job (pending, or running with an expired lease). */
  async claim(
    owner: string,
    now: number,
    leaseMs: number,
    kinds?: string[],
  ): Promise<PgJob | undefined> {
    return this.db.tx(async (c) => {
      const r = await c.query<JobRow>(
        `SELECT * FROM seam_jobs
         WHERE ((status = 'pending' AND run_at <= $1) OR (status = 'running' AND lease_until <= $1))
           AND ($2::text[] IS NULL OR kind = ANY($2::text[]))
         ORDER BY run_at, created_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [now, kinds ?? null],
      );
      const due = r.rows[0];
      if (!due) return undefined;
      const recovered = due.status === "running";
      const u = await c.query<JobRow>(
        `UPDATE seam_jobs SET status = 'running', attempts = attempts + 1, lease_owner = $2, lease_token = $3,
           lease_until = $4, updated_at = $5, last_error = CASE WHEN $6 THEN 'lease expired (worker crashed or stalled)' ELSE last_error END
         WHERE id = $1 RETURNING *`,
        [due.id, owner, randomUUID(), now + leaseMs, now, recovered],
      );
      return toJob(u.rows[0]!);
    });
  }

  private async fenced(sql: string, params: unknown[], id: string): Promise<JobRow> {
    const r = await this.db.query<JobRow>(sql, params);
    if (!r.rows[0]) throw new PgLeaseLostError(id);
    return r.rows[0];
  }

  private static readonly HELD =
    "id = $1 AND status = 'running' AND lease_token = $2::uuid AND lease_until >= $3";

  async heartbeat(id: string, token: string, now: number, leaseMs: number): Promise<void> {
    await this.fenced(
      `UPDATE seam_jobs SET lease_until = $4, updated_at = $3 WHERE ${PgJobQueue.HELD} RETURNING *`,
      [id, token, now, now + leaseMs],
      id,
    );
  }

  async complete(id: string, token: string, now: number, result?: unknown): Promise<void> {
    await this.fenced(
      `UPDATE seam_jobs SET status = 'succeeded', result = $4::jsonb, lease_owner = NULL, lease_token = NULL,
         lease_until = NULL, updated_at = $3 WHERE ${PgJobQueue.HELD} RETURNING *`,
      [id, token, now, result === undefined ? null : toJson(result)],
      id,
    );
  }

  async fail(
    id: string,
    token: string,
    now: number,
    error: string,
    retryable: boolean,
  ): Promise<PgJob> {
    return this.db.tx(async (c) => {
      const r = await c.query<JobRow>(
        `SELECT * FROM seam_jobs WHERE ${PgJobQueue.HELD} FOR UPDATE`,
        [id, token, now],
      );
      const j = r.rows[0];
      if (!j) throw new PgLeaseLostError(id);
      const retry = retryable && j.attempts < j.max_attempts;
      const runAt = retry
        ? now + Math.min(this.max, this.base * 2 ** (j.attempts - 1))
        : num(j.run_at);
      const u = await c.query<JobRow>(
        `UPDATE seam_jobs SET status = $2, run_at = $3, last_error = $4, lease_owner = NULL, lease_token = NULL,
           lease_until = NULL, updated_at = $5 WHERE id = $1 RETURNING *`,
        [id, retry ? "pending" : "dead", runAt, error.slice(0, 2000), now],
      );
      return toJob(u.rows[0]!);
    });
  }

  async cancel(key: string, now: number): Promise<boolean> {
    const r = await this.db.query(
      `UPDATE seam_jobs SET status = 'cancelled', lease_owner = NULL, lease_token = NULL, lease_until = NULL, updated_at = $2
       WHERE key = $1 AND status IN ('pending','running')`,
      [key, now],
    );
    return r.rowCount === 1;
  }

  async get(key: string): Promise<PgJob | undefined> {
    const r = await this.db.query<JobRow>("SELECT * FROM seam_jobs WHERE key = $1", [key]);
    return r.rows[0] && toJob(r.rows[0]);
  }

  async list(status?: PgJobStatus, limit = 1000): Promise<PgJob[]> {
    const r = await this.db.query<JobRow>(
      "SELECT * FROM seam_jobs WHERE ($1::text IS NULL OR status = $1) ORDER BY run_at, created_at LIMIT $2",
      [status ?? null, limit],
    );
    return r.rows.map(toJob);
  }

  /** Earliest time a job becomes claimable (pending run_at or running lease expiry), if any. */
  async nextDueAt(kinds?: string[]): Promise<number | undefined> {
    const r = await this.db.query<{ t: string | null }>(
      `SELECT min(CASE WHEN status = 'pending' THEN run_at ELSE lease_until END) AS t FROM seam_jobs
       WHERE status IN ('pending','running') AND ($1::text[] IS NULL OR kind = ANY($1::text[]))`,
      [kinds ?? null],
    );
    const t = r.rows[0]?.t;
    return t === null || t === undefined ? undefined : num(t);
  }

  async counts(): Promise<Record<PgJobStatus, number>> {
    const r = await this.db.query<{ status: PgJobStatus; n: string }>(
      "SELECT status, count(*) AS n FROM seam_jobs GROUP BY status",
    );
    const out = { pending: 0, running: 0, succeeded: 0, dead: 0, cancelled: 0 };
    for (const x of r.rows) out[x.status] = num(x.n);
    return out;
  }

  async prune(olderThan: number): Promise<number> {
    return (
      await this.db.query(
        "DELETE FROM seam_jobs WHERE status IN ('succeeded','dead','cancelled') AND updated_at < $1",
        [olderThan],
      )
    ).rowCount;
  }
}
