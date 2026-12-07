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
  put(i: StoredIntent): void | Promise<void>;
  list(userId: string): StoredIntent[] | Promise<StoredIntent[]>;
  get(userId: string, id: string): StoredIntent | undefined | Promise<StoredIntent | undefined>;
}

/** Durable identity state (Postgres in production): sign-in nonces, sessions and users. */
export interface IdentityPersistence {
  issueNonce(nonce: string, address: string, expiresAt: number): Promise<void>;
  consumeNonce(nonce: string, address: string, now: number): Promise<"ok" | "unknown" | "reused">;
  recordSession(s: {
    sid: string;
    userId: string;
    scope: string;
    issuedAt: number;
    expiresAt: number;
  }): Promise<void>;
  sessionActive(sid: string, now: number): Promise<boolean>;
  revokeSession(sid: string, now: number): Promise<void>;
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
