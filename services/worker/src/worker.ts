/**
 * Worker loop: claims due jobs, runs the handler for their kind and records the outcome.
 * The kill switch stops new claims (reads and scheduling continue). A handler can only finish
 * a job while it still holds the lease, so a stalled worker cannot overwrite a recovered run.
 */
import type { Authorizer, FinancialEngine, PipelineRun } from "@seam/intents";
import type { SeamEvent } from "@seam/notifications";
import { LeaseLostError, type Job, type JobQueue } from "./queue.js";
import { INTENT_JOB, type IntentJobPayload } from "./scheduler.js";

export type HandlerOutcome =
  { ok: true; result?: unknown } | { ok: false; error: string; retryable: boolean };

export type Handler = (job: Job, ctx: { heartbeat: () => void }) => Promise<HandlerOutcome>;

export interface WorkerOptions {
  id: string;
  queue: JobQueue;
  handlers: Record<string, Handler>;
  now?: () => number;
  leaseMs?: number;
  /** When true no new jobs are claimed. Wire to AdapterRegistry.killSwitchEngaged. */
  halted?: () => boolean;
  onEvent?: (e: WorkerEvent) => void;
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
      const job = this.o.queue.claim(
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
          retryable: !(e instanceof LeaseLostError),
        };
      }
      try {
        if (outcome.ok) {
          this.o.queue.complete(job.id, token, this.now(), outcome.result);
          this.emit({ type: "succeeded", jobKey: job.key });
        } else {
          const after = this.o.queue.fail(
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
        if (!(e instanceof LeaseLostError)) throw e;
        this.emit({ type: "lease-lost", jobKey: job.key, detail: e.message });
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
