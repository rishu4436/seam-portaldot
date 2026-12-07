/**
 * Turns scheduled intents into deterministic execution slots. The job key encodes the slot, so
 * re-running the scheduler (or several schedulers) never creates a second job for the same slot.
 */
import { intentActive, type FinancialIntent } from "@seam/intents";
import type { Job, JobQueue } from "./queue.js";

export const INTENT_JOB = "intent-execution";

export interface IntentJobPayload {
  intent: FinancialIntent;
  slot: number;
}

export function currentSlot(intent: FinancialIntent, nowSeconds: number): number | null {
  if (!intent.schedule) return null;
  if (!intentActive(intent, nowSeconds).active) return null;
  return Math.floor((nowSeconds - intent.createdAt) / intent.schedule.everySeconds);
}

export function slotKey(intent: FinancialIntent, slot: number): string {
  return `intent:${intent.owner.account}:${intent.strategyId}:${slot}`;
}

/** Enqueue the current slot of every active scheduled intent; cancel pending jobs of inactive ones. */
export function scheduleIntents(
  queue: JobQueue,
  intents: FinancialIntent[],
  nowMs: number,
): { enqueued: string[]; cancelled: string[] } {
  const now = Math.floor(nowMs / 1000);
  const enqueued: string[] = [];
  const cancelled: string[] = [];
  for (const intent of intents) {
    const slot = currentSlot(intent, now);
    if (slot === null) {
      for (const j of queue.list("pending"))
        if (
          j.kind === INTENT_JOB &&
          (j.payload as IntentJobPayload).intent.strategyId === intent.strategyId &&
          (j.payload as IntentJobPayload).intent.owner.account === intent.owner.account &&
          queue.cancel(j.key, nowMs)
        )
          cancelled.push(j.key);
      continue;
    }
    const key = slotKey(intent, slot);
    const runAt = (intent.createdAt + slot * intent.schedule!.everySeconds) * 1000;
    const { created } = queue.enqueue<IntentJobPayload>(
      INTENT_JOB,
      key,
      { intent, slot },
      runAt,
      nowMs,
    );
    if (created) enqueued.push(key);
  }
  return { enqueued, cancelled };
}

/** Queue operations the async scheduler needs (file JobQueue or @seam/db PgJobQueue). */
export interface SchedulerQueue {
  enqueue<P>(
    kind: string,
    key: string,
    payload: P,
    runAt: number,
    now: number,
  ): { created: boolean } | Promise<{ created: boolean }>;
  list(status?: "pending"): Job[] | Promise<Job[]>;
  cancel(key: string, now: number): boolean | Promise<boolean>;
}

/** Same as `scheduleIntents`, for an async (Postgres) queue. */
export async function scheduleIntentsAsync(
  queue: SchedulerQueue,
  intents: FinancialIntent[],
  nowMs: number,
): Promise<{ enqueued: string[]; cancelled: string[] }> {
  const now = Math.floor(nowMs / 1000);
  const enqueued: string[] = [];
  const cancelled: string[] = [];
  let pending: Job[] | undefined;
  for (const intent of intents) {
    const slot = currentSlot(intent, now);
    if (slot === null) {
      pending ??= await queue.list("pending");
      for (const j of pending)
        if (
          j.kind === INTENT_JOB &&
          (j.payload as IntentJobPayload).intent.strategyId === intent.strategyId &&
          (j.payload as IntentJobPayload).intent.owner.account === intent.owner.account &&
          (await queue.cancel(j.key, nowMs))
        )
          cancelled.push(j.key);
      continue;
    }
    const key = slotKey(intent, slot);
    const runAt = (intent.createdAt + slot * intent.schedule!.everySeconds) * 1000;
    const { created } = await queue.enqueue<IntentJobPayload>(
      INTENT_JOB,
      key,
      { intent, slot },
      runAt,
      nowMs,
    );
    if (created) enqueued.push(key);
  }
  return { enqueued, cancelled };
}
