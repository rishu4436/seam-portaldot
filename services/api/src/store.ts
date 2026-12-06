import type { FinancialIntent } from "@seam/intents";

export interface StoredIntent {
  id: string;
  userId: string;
  digest: string;
  intent: FinancialIntent;
  createdAt: number;
}

/** Per-user intent storage. Every read/write is scoped by userId (multi-user isolation). */
export interface IntentStore {
  put(i: StoredIntent): void;
  list(userId: string): StoredIntent[];
  get(userId: string, id: string): StoredIntent | undefined;
}

export class MemoryIntentStore implements IntentStore {
  private byUser = new Map<string, Map<string, StoredIntent>>();
  put(i: StoredIntent) {
    const m = this.byUser.get(i.userId) ?? new Map<string, StoredIntent>();
    m.set(i.id, structuredClone(i));
    this.byUser.set(i.userId, m);
  }
  list(userId: string) {
    return [...(this.byUser.get(userId)?.values() ?? [])].map((x) => structuredClone(x));
  }
  get(userId: string, id: string) {
    const v = this.byUser.get(userId)?.get(id);
    return v && structuredClone(v);
  }
}
