/**
 * Hosted worker runtime on Postgres (@seam/db): job loop on PgJobQueue (SKIP LOCKED claims,
 * fenced leases), once-only execution claims, the KVM finalized-event indexer, and a heartbeat.
 *
 * DB-frugal by design so a free serverless Postgres (Neon) can scale to zero: when no job is due
 * the loop sleeps until the next due time (bounded by `idleMs`), and the indexer runs every
 * `indexerIntervalMs`. Lower both on paid compute for tighter monitoring. In-process enqueues
 * call `wake()` so new work does not wait for the idle sleep.
 */
import { randomUUID } from "node:crypto";
import {
  ChainEventStore,
  ExecutionClaims,
  PgJobQueue,
  WorkerHeartbeats,
  migrate,
  type Db,
} from "@seam/db";
import { KvmLogIndexer, RecoveryRequiredError, type EthRpc } from "./indexer.js";
import { Worker, onceOnly, type Handler, type WorkerEvent } from "./worker.js";

export const SELFTEST_JOB = "seam-selftest";

export interface SelftestPayload {
  /** How long the job "works" (heartbeating), to allow kill tests mid-run. */
  workMs: number;
}

/** Self-test job: proves claim/lease/heartbeat/once-only end to end without touching any chain. */
export function selftestHandler(now: () => number = Date.now): Handler {
  return async (job, ctx) => {
    const { workMs } = job.payload as SelftestPayload;
    const end = now() + Math.min(Math.max(0, workMs), 120_000);
    while (now() < end) {
      await new Promise((r) => setTimeout(r, Math.min(2_000, end - now())));
      await ctx.heartbeat();
    }
    return { ok: true, result: { doneAt: now(), attempt: job.attempts } };
  };
}

export interface IndexerConfig {
  stream: string;
  chainId: number;
  rpc: EthRpc;
  addresses: string[];
  startBlock: number;
  abiVersion?: string;
}

export interface RuntimeOptions {
  db: Db;
  workerId?: string;
  handlers?: Record<string, Handler>;
  /** Handlers wrapped with the durable once-only gate. Self-test is always gated. */
  gated?: string[];
  indexers?: IndexerConfig[];
  /** Other indexers (e.g. SubstrateEventIndexer) built on this runtime's event store. */
  customIndexers?: {
    stream: string;
    create: (store: ChainEventStore) => { tick(): Promise<{ caughtUp: boolean }> };
  }[];
  idleMs?: number;
  indexerIntervalMs?: number;
  leaseMs?: number;
  halted?: () => boolean;
  log?: (line: string) => void;
  now?: () => number;
}

export interface RuntimeStatus {
  workerId: string;
  startedAt: number;
  loops: number;
  jobsProcessed: number;
  lastLoopAt?: number;
  lastError?: string;
  indexers: Record<
    string,
    { lastRunAt?: number; lastResult?: unknown; lastError?: string; halted?: boolean }
  >;
  recent: WorkerEvent[];
}

export class WorkerRuntime {
  readonly queue: PgJobQueue;
  readonly claims: ExecutionClaims;
  readonly events: ChainEventStore;
  private readonly beats: WorkerHeartbeats;
  private readonly worker: Worker;
  private readonly indexers: {
    stream: string;
    ix: { tick(): Promise<{ caughtUp: boolean }> };
    nextAt: number;
    failures: number;
  }[];
  private readonly now: () => number;
  private readonly idleMs: number;
  private readonly indexerMs: number;
  private stopping = false;
  private wakeUp: (() => void) | undefined;
  private loopDone: Promise<void> | undefined;
  readonly status: RuntimeStatus;

  constructor(private readonly o: RuntimeOptions) {
    this.now = o.now ?? Date.now;
    this.idleMs = o.idleMs ?? 20 * 60_000;
    this.indexerMs = o.indexerIntervalMs ?? 20 * 60_000;
    const id = o.workerId ?? `worker-${randomUUID().slice(0, 8)}`;
    this.queue = new PgJobQueue(o.db);
    this.claims = new ExecutionClaims(o.db, this.now);
    this.events = new ChainEventStore(o.db, this.now);
    this.beats = new WorkerHeartbeats(o.db);
    this.status = {
      workerId: id,
      startedAt: this.now(),
      loops: 0,
      jobsProcessed: 0,
      indexers: {},
      recent: [],
    };
    const gated = new Set([SELFTEST_JOB, ...(o.gated ?? [])]);
    const all: Record<string, Handler> = {
      [SELFTEST_JOB]: selftestHandler(this.now),
      ...(o.handlers ?? {}),
    };
    const handlers = Object.fromEntries(
      Object.entries(all).map(([k, h]) => [k, gated.has(k) ? onceOnly(this.claims, id, h) : h]),
    );
    this.worker = new Worker({
      id,
      queue: this.queue,
      handlers,
      now: this.now,
      leaseMs: o.leaseMs ?? 60_000,
      ...(o.halted ? { halted: o.halted } : {}),
      onEvent: (e) => {
        this.status.recent = [...this.status.recent.slice(-49), e];
        o.log?.(`[worker ${id}] ${e.type} ${e.jobKey ?? ""} ${e.detail ?? ""}`.trim());
      },
    });
    this.indexers = [
      ...(o.indexers ?? []).map((cfg) => ({
        stream: cfg.stream,
        ix: new KvmLogIndexer({ ...cfg, store: this.events, provisional: true }),
        nextAt: 0,
        failures: 0,
      })),
      ...(o.customIndexers ?? []).map((c) => ({
        stream: c.stream,
        ix: c.create(this.events),
        nextAt: 0,
        failures: 0,
      })),
    ];
    for (const i of this.indexers) this.status.indexers[i.stream] = {};
  }

  get id(): string {
    return this.status.workerId;
  }

  /** Run migrations, then loop in the background until stop(). */
  async start(): Promise<void> {
    await migrate(this.o.db);
    this.loopDone = this.loop();
  }

  wake(): void {
    this.wakeUp?.();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.worker.stop();
    this.wake();
    await this.loopDone;
  }

  private async runIndexers(): Promise<void> {
    for (const i of this.indexers) {
      const s = this.status.indexers[i.stream]!;
      if (s.halted || this.now() < i.nextAt) continue;
      try {
        const r = await i.ix.tick();
        s.lastResult = r;
        delete s.lastError;
        i.failures = 0;
        // gap backfill: while behind finality, run again on the next loop (jobs still get turns)
        i.nextAt = r.caughtUp ? this.now() + this.indexerMs : this.now();
      } catch (e) {
        s.lastError = (e as Error).message;
        if (e instanceof RecoveryRequiredError) s.halted = true;
        i.failures += 1;
        // retry with capped exponential backoff
        i.nextAt = this.now() + Math.min(this.indexerMs, 5_000 * 2 ** Math.min(i.failures, 10));
      }
      s.lastRunAt = this.now();
    }
  }

  private async loop(): Promise<void> {
    while (!this.stopping) {
      let sleep = this.idleMs;
      try {
        await this.runIndexers();
        const n = await this.worker.tick(25);
        this.status.jobsProcessed += n;
        this.status.loops += 1;
        this.status.lastLoopAt = this.now();
        delete this.status.lastError;
        await this.beats.beat(this.id, this.status.startedAt, this.now(), {
          loops: this.status.loops,
          jobsProcessed: this.status.jobsProcessed,
          indexers: this.status.indexers,
        });
        const due = await this.queue.nextDueAt(
          Object.keys(this.o.handlers ?? {}).concat(SELFTEST_JOB),
        );
        const nextIx = Math.min(...this.indexers.map((i) => i.nextAt), Infinity);
        const wakeAt = Math.min(due ?? Infinity, nextIx, this.now() + this.idleMs);
        sleep = n >= 25 ? 0 : Math.max(250, wakeAt - this.now());
      } catch (e) {
        this.status.lastError = (e as Error).message;
        this.o.log?.(`[worker ${this.id}] loop error: ${(e as Error).message}`);
        sleep = 15_000;
      }
      if (this.stopping) break;
      await new Promise<void>((r) => {
        const t = setTimeout(r, sleep);
        this.wakeUp = () => {
          clearTimeout(t);
          r();
        };
      });
      this.wakeUp = undefined;
    }
  }
}
