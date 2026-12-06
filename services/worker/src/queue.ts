/**
 * Durable job queue. Jobs are deduplicated by key, claimed under a time-limited lease with a
 * fencing token, retried with capped exponential backoff and moved to `dead` after the last
 * attempt. Expired leases (a crashed worker) make the job claimable again.
 */
import { randomUUID } from "node:crypto";
import { JsonDocument } from "./file-store.js";

export type JobStatus = "pending" | "running" | "succeeded" | "dead" | "cancelled";

export interface Job<P = unknown> {
  id: string;
  key: string;
  kind: string;
  payload: P;
  status: JobStatus;
  runAt: number;
  attempts: number;
  maxAttempts: number;
  lease?: { owner: string; token: string; until: number };
  lastError?: string;
  result?: unknown;
  createdAt: number;
  updatedAt: number;
}

export interface QueueOptions {
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  defaultMaxAttempts?: number;
}

interface Doc {
  jobs: Job[];
}

export class LeaseLostError extends Error {
  constructor(id: string) {
    super(`lease on job ${id} is no longer held`);
    this.name = "LeaseLostError";
  }
}

export class JobQueue {
  private readonly doc: JsonDocument<Doc>;
  private readonly base: number;
  private readonly max: number;
  private readonly attempts: number;

  constructor(path: string, o: QueueOptions = {}) {
    this.doc = new JsonDocument<Doc>(path, () => ({ jobs: [] }));
    this.base = o.baseBackoffMs ?? 5_000;
    this.max = o.maxBackoffMs ?? 15 * 60_000;
    this.attempts = o.defaultMaxAttempts ?? 5;
  }

  /** Add a job unless one with the same key already exists. Returns the existing or new job. */
  enqueue<P>(
    kind: string,
    key: string,
    payload: P,
    runAt: number,
    now: number,
    maxAttempts = this.attempts,
  ): { job: Job<P>; created: boolean } {
    const existing = this.doc.get().jobs.find((j) => j.key === key);
    if (existing) return { job: existing as Job<P>, created: false };
    const job: Job<P> = {
      id: randomUUID(),
      key,
      kind,
      payload,
      status: "pending",
      runAt,
      attempts: 0,
      maxAttempts,
      createdAt: now,
      updatedAt: now,
    };
    this.doc.update((d) => d.jobs.push(job as Job));
    return { job, created: true };
  }

  /** Claim the earliest due job (pending, or running with an expired lease). */
  claim(owner: string, now: number, leaseMs: number, kinds?: string[]): Job | undefined {
    const due = this.doc
      .get()
      .jobs.filter(
        (j) =>
          (!kinds || kinds.includes(j.kind)) &&
          ((j.status === "pending" && j.runAt <= now) ||
            (j.status === "running" && (j.lease?.until ?? 0) <= now)),
      )
      .sort((a, b) => a.runAt - b.runAt || a.createdAt - b.createdAt)[0];
    if (!due) return undefined;
    return this.doc.update(() => {
      const recovered = due.status === "running";
      due.status = "running";
      due.attempts += 1;
      due.lease = { owner, token: randomUUID(), until: now + leaseMs };
      if (recovered) due.lastError = "lease expired (worker crashed or stalled)";
      due.updatedAt = now;
      return { ...due };
    });
  }

  private held(id: string, token: string, now: number): Job {
    const j = this.doc.get().jobs.find((x) => x.id === id);
    if (!j || j.status !== "running" || j.lease?.token !== token || j.lease.until < now)
      throw new LeaseLostError(id);
    return j;
  }

  heartbeat(id: string, token: string, now: number, leaseMs: number): void {
    const j = this.held(id, token, now);
    this.doc.update(() => {
      j.lease = { ...j.lease!, until: now + leaseMs };
      j.updatedAt = now;
    });
  }

  complete(id: string, token: string, now: number, result?: unknown): void {
    const j = this.held(id, token, now);
    this.doc.update(() => {
      j.status = "succeeded";
      j.result = result;
      j.lease = undefined;
      j.updatedAt = now;
    });
  }

  /** Record a failure. Retryable failures are rescheduled with backoff until attempts run out. */
  fail(id: string, token: string, now: number, error: string, retryable: boolean): Job {
    const j = this.held(id, token, now);
    return this.doc.update(() => {
      j.lastError = error;
      j.lease = undefined;
      j.updatedAt = now;
      if (retryable && j.attempts < j.maxAttempts) {
        j.status = "pending";
        j.runAt = now + Math.min(this.max, this.base * 2 ** (j.attempts - 1));
      } else j.status = "dead";
      return { ...j };
    });
  }

  cancel(key: string, now: number): boolean {
    const j = this.doc.get().jobs.find((x) => x.key === key);
    if (!j || j.status === "succeeded" || j.status === "dead") return false;
    this.doc.update(() => {
      j.status = "cancelled";
      j.lease = undefined;
      j.updatedAt = now;
    });
    return true;
  }

  get(key: string): Job | undefined {
    const j = this.doc.get().jobs.find((x) => x.key === key);
    return j ? { ...j } : undefined;
  }

  list(status?: JobStatus): Job[] {
    return this.doc
      .get()
      .jobs.filter((j) => !status || j.status === status)
      .map((j) => ({ ...j }));
  }

  /** Drop finished jobs older than `olderThan` to bound the file. */
  prune(olderThan: number): number {
    const before = this.doc.get().jobs.length;
    const keep = (j: Job) =>
      !(["succeeded", "dead", "cancelled"] as JobStatus[]).includes(j.status) ||
      j.updatedAt >= olderThan;
    if (this.doc.get().jobs.every(keep)) return 0;
    this.doc.update((d) => {
      d.jobs = d.jobs.filter(keep);
    });
    return before - this.doc.get().jobs.length;
  }
}
