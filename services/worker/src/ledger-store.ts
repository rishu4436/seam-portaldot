/** File-backed spend ledger store, so spend caps and idempotency survive restarts. */
import type { LedgerStore, SpendRecord } from "@seam/intents";
import { JsonDocument } from "./file-store.js";

type Raw = Record<string, Omit<SpendRecord, "amount"> & { amount: string }>;

export class FileLedgerStore implements LedgerStore {
  private readonly doc: JsonDocument<Record<string, SpendRecord>>;

  constructor(path: string) {
    this.doc = new JsonDocument(
      path,
      () => ({}),
      (raw) =>
        Object.fromEntries(
          Object.entries(raw as Raw).map(([k, r]) => [k, { ...r, amount: BigInt(r.amount) }]),
        ),
    );
  }

  get(key: string): SpendRecord | undefined {
    const r = this.doc.get()[key];
    return r ? { ...r } : undefined;
  }

  put(record: SpendRecord): void {
    this.doc.update((d) => {
      d[record.idempotencyKey] = { ...record };
    });
  }

  forStrategy(strategyId: string): SpendRecord[] {
    return Object.values(this.doc.get())
      .filter((r) => r.strategyId === strategyId)
      .map((r) => ({ ...r }));
  }
}
