/**
 * Spend ledger enforcing an intent's total cap, per-execution cap, daily execution count and
 * cooldown, with idempotency keys so a retried job can never spend twice.
 */
import type { FinancialIntent } from "./schema.js";

export interface SpendRecord {
  idempotencyKey: string;
  strategyId: string;
  amount: bigint;
  at: number;
  status: "reserved" | "committed" | "released";
}

export type ReserveResult =
  | { ok: true; record: SpendRecord; duplicate: boolean }
  | {
      ok: false;
      reason: "total-cap" | "per-execution-cap" | "daily-limit" | "cooldown" | "inactive";
      detail: string;
    };

export interface LedgerStore {
  get(key: string): SpendRecord | undefined;
  put(record: SpendRecord): void;
  forStrategy(strategyId: string): SpendRecord[];
}

export class MemoryLedgerStore implements LedgerStore {
  private records = new Map<string, SpendRecord>();
  get(key: string) {
    return this.records.get(key);
  }
  put(r: SpendRecord) {
    this.records.set(r.idempotencyKey, { ...r });
  }
  forStrategy(id: string) {
    return [...this.records.values()].filter((r) => r.strategyId === id);
  }
}

export class SpendLedger {
  constructor(private readonly store: LedgerStore = new MemoryLedgerStore()) {}

  spent(strategyId: string): bigint {
    return this.store
      .forStrategy(strategyId)
      .filter((r) => r.status !== "released")
      .reduce((a, r) => a + r.amount, 0n);
  }

  reserve(
    intent: FinancialIntent,
    idempotencyKey: string,
    amount: bigint,
    nowSeconds: number,
  ): ReserveResult {
    const existing = this.store.get(idempotencyKey);
    // A released reservation never reached the chain, so the same run may try again.
    if (existing && existing.status !== "released") {
      if (existing.strategyId !== intent.strategyId || existing.amount !== amount) {
        throw new Error(`idempotency key ${idempotencyKey} reused with different parameters`);
      }
      return { ok: true, record: existing, duplicate: true };
    }
    if (intent.revoked || nowSeconds >= intent.expiresAt)
      return { ok: false, reason: "inactive", detail: "intent revoked or expired" };
    if (amount <= 0n) throw new Error("amount must be positive");
    const l = intent.limits;
    if (amount > BigInt(l.maxSpendPerExecution))
      return {
        ok: false,
        reason: "per-execution-cap",
        detail: `${amount} > ${l.maxSpendPerExecution}`,
      };
    const spent = this.spent(intent.strategyId);
    if (spent + amount > BigInt(l.maxSpendTotal))
      return {
        ok: false,
        reason: "total-cap",
        detail: `${spent} + ${amount} > ${l.maxSpendTotal}`,
      };
    const live = this.store.forStrategy(intent.strategyId).filter((r) => r.status !== "released");
    const today = live.filter((r) => nowSeconds - r.at < 86_400);
    if (today.length >= l.maxExecutionsPerDay)
      return { ok: false, reason: "daily-limit", detail: `${today.length} executions in 24 h` };
    const last = live.reduce((m, r) => Math.max(m, r.at), -Infinity);
    if (nowSeconds - last < l.cooldownSeconds)
      return { ok: false, reason: "cooldown", detail: `${nowSeconds - last}s since last` };
    const record: SpendRecord = {
      idempotencyKey,
      strategyId: intent.strategyId,
      amount,
      at: nowSeconds,
      status: "reserved",
    };
    this.store.put(record);
    return { ok: true, record, duplicate: false };
  }

  commit(idempotencyKey: string): void {
    const r = this.store.get(idempotencyKey);
    if (!r) throw new Error("unknown reservation");
    if (r.status === "released") throw new Error("cannot commit a released reservation");
    this.store.put({ ...r, status: "committed" });
  }

  /** Release only reservations that never reached the chain. */
  release(idempotencyKey: string): void {
    const r = this.store.get(idempotencyKey);
    if (!r) throw new Error("unknown reservation");
    if (r.status === "committed") throw new Error("cannot release a committed spend");
    this.store.put({ ...r, status: "released" });
  }
}
