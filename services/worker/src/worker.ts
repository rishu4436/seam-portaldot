/**
 * Worker loop: claims due jobs, runs the handler for their kind and records the outcome.
 * The kill switch stops new claims (reads and scheduling continue). A handler can only finish
 * a job while it still holds the lease, so a stalled worker cannot overwrite a recovered run.
 */
import type { Authorizer, FinancialEngine, PipelineRun } from "@seam/intents";
import type { SeamEvent } from "@seam/notifications";
import { LeaseLostError, type Job } from "./queue.js";
import { INTENT_JOB, type IntentJobPayload } from "./scheduler.js";

export type HandlerOutcome =
  { ok: true; result?: unknown } | { ok: false; error: string; retryable: boolean };

export type Handler = (
  job: Job,
  ctx: { heartbeat: () => void | Promise<void> },
) => Promise<HandlerOutcome>;

type MaybePromise<T> = T | Promise<T>;

/** The queue operations the worker needs: the file JobQueue (sync) or @seam/db PgJobQueue (async). */
export interface QueueLike {
  claim(
    owner: string,
    now: number,
    leaseMs: number,
    kinds?: string[],
  ): MaybePromise<Job | undefined>;
  heartbeat(id: string, token: string, now: number, leaseMs: number): MaybePromise<void>;
  complete(id: string, token: string, now: number, result?: unknown): MaybePromise<void>;
  fail(
    id: string,
    token: string,
    now: number,
    error: string,
    retryable: boolean,
  ): MaybePromise<Job>;
}

/** Is this a lease-lost error from either queue implementation? */
export const isLeaseLost = (e: unknown): boolean =>
  e instanceof LeaseLostError || (e instanceof Error && e.name === "LeaseLostError");

export interface WorkerOptions {
  id: string;
  queue: QueueLike;
  handlers: Record<string, Handler>;
  now?: () => number;
  leaseMs?: number;
  /** When true no new jobs are claimed. Wire to AdapterRegistry.killSwitchEngaged. */
  halted?: () => boolean;
  onEvent?: (e: WorkerEvent) => void;
  /** Runs after a handler and before its job is acknowledged (e.g. flush a write-behind ledger). */
  beforeAck?: () => Promise<void>;
}

export interface WorkerEvent {
  type: "claimed" | "succeeded" | "retrying" | "dead" | "lease-lost" | "halted";
  jobKey?: string;
  detail?: string;
  at: number;
}

export class Worker {
  private readonly now: () => number;
  private readonly leaseMs: number;
  private stopping = false;

  constructor(private readonly o: WorkerOptions) {
    this.now = o.now ?? Date.now;
    this.leaseMs = o.leaseMs ?? 120_000;
  }

  private emit(e: Omit<WorkerEvent, "at">) {
    this.o.onEvent?.({ ...e, at: this.now() });
  }

  /** Process due jobs until none are left or `max` were handled. Returns the number processed. */
  async tick(max = 10): Promise<number> {
    let n = 0;
    while (n < max && !this.stopping) {
      if (this.o.halted?.()) {
        this.emit({ type: "halted", detail: "kill switch engaged" });
        break;
      }
      const job = await this.o.queue.claim(
        this.o.id,
        this.now(),
        this.leaseMs,
        Object.keys(this.o.handlers),
      );
      if (!job) break;
      n += 1;
      this.emit({ type: "claimed", jobKey: job.key, detail: `attempt ${job.attempts}` });
      const token = job.lease!.token;
      let outcome: HandlerOutcome;
      try {
        outcome = await this.o.handlers[job.kind](job, {
          heartbeat: () => this.o.queue.heartbeat(job.id, token, this.now(), this.leaseMs),
        });
      } catch (e) {
        outcome = {
          ok: false,
          error: (e as Error).message,
          retryable: !isLeaseLost(e),
        };
      }
      try {
        // Durability first: if persisting side state fails, the lease simply expires and the job
        // is recovered (the execution claim stops a second run), instead of acking unsaved work.
        await this.o.beforeAck?.();
        if (outcome.ok) {
          await this.o.queue.complete(job.id, token, this.now(), outcome.result);
          this.emit({ type: "succeeded", jobKey: job.key });
        } else {
          const after = await this.o.queue.fail(
            job.id,
            token,
            this.now(),
            outcome.error,
            outcome.retryable,
          );
          this.emit({
            type: after.status === "dead" ? "dead" : "retrying",
            jobKey: job.key,
            detail: outcome.error,
          });
        }
      } catch (e) {
        if (!isLeaseLost(e)) throw e;
        this.emit({ type: "lease-lost", jobKey: job.key, detail: (e as Error).message });
      }
    }
    return n;
  }

  /** Run `tick` every `intervalMs` until `stop()` is called. */
  async run(intervalMs: number): Promise<void> {
    while (!this.stopping) {
      await this.tick();
      if (!this.stopping) await new Promise((r) => setTimeout(r, intervalMs));
    }
  }

  stop(): void {
    this.stopping = true;
  }
}

/**
 * Handler that runs a scheduled intent through the Financial Engine. The run id is the job key,
 * so a retry after a crash hits the spend ledger's idempotency check instead of spending twice.
 */
export function intentHandler(
  engine: FinancialEngine,
  authorize: Authorizer,
  notify?: (e: SeamEvent) => void,
  now: () => number = Date.now,
): Handler {
  return async (job) => {
    const { intent } = job.payload as IntentJobPayload;
    const run: PipelineRun = await engine.run(job.key, intent, authorize);
    const summary = {
      state: run.state,
      txHashes: run.submission?.txHashes ?? [],
      problems: run.problems,
    };
    const event = (severity: SeamEvent["severity"], type: SeamEvent["type"], title: string): void =>
      notify?.({
        id: `${job.key}:${run.state}`,
        userId: intent.owner.account,
        type,
        severity,
        subject: intent.strategyId,
        title,
        detail: `${intent.strategyId}: ${run.state}${run.problems.length ? ` (${run.problems.join("; ")})` : ""}`,
        occurredAt: Math.floor(now() / 1000),
      });
    switch (run.state) {
      case "SUCCEEDED":
        event("info", "strategy", "Strategy executed and verified");
        return { ok: true, result: summary };
      case "UNVERIFIED":
        // Something reached the chain; never retry blindly. Needs reconciliation.
        event("warning", "strategy", "Strategy execution needs verification");
        return { ok: true, result: { ...summary, needsReconciliation: true } };
      case "BLOCKED":
        if (run.problems.some((p) => p.startsWith("duplicate run")))
          return { ok: true, result: { ...summary, needsReconciliation: true } };
        event("warning", "strategy", "Strategy execution blocked");
        return { ok: false, error: run.problems.join("; "), retryable: false };
      default: {
        // FAILED: retry only when nothing was submitted.
        const retryable = !run.submission;
        if (!retryable) event("critical", "tx-failed", "Strategy transaction failed");
        return { ok: false, error: run.problems.join("; "), retryable };
      }
    }
  };
}

export { INTENT_JOB };

/** Durable once-only gate (e.g. @seam/db ExecutionClaims). */
export interface ClaimGate {
  claim(effectKey: string, owner: string, jobKey?: string): Promise<boolean>;
  record(effectKey: string, outcome: unknown): Promise<void>;
  release(effectKey: string): Promise<void>;
}

/**
 * Wrap a handler so its side effect runs at most once per job key, across processes and crashes.
 * The claim is written durably BEFORE the handler runs. If a claim already exists (an earlier
 * attempt crashed or another worker ran it), the job is NOT executed again: it is acknowledged as
 * needing reconciliation. A failure the handler marks retryable (nothing reached the chain)
 * releases the claim so the retry may run.
 */
export function onceOnly(gate: ClaimGate, owner: string, handler: Handler): Handler {
  return async (job, ctx) => {
    if (!(await gate.claim(job.key, owner, job.key)))
      return {
        ok: true,
        result: {
          needsReconciliation: true,
          reason: "already claimed by an earlier attempt or another worker; not executed again",
        },
      };
    let out: HandlerOutcome;
    try {
      out = await handler(job, ctx);
    } catch (e) {
      // Unknown outcome: keep the claim (never re-execute blindly).
      await gate.record(job.key, { error: (e as Error).message, unknown: true });
      throw e;
    }
    if (!out.ok && out.retryable) await gate.release(job.key);
    else await gate.record(job.key, out);
    return out;
  };
}
