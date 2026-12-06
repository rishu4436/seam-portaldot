/**
 * Agent memory: a small set of preferences that the USER writes (Settings or the API). The agent and any model can
 * only read it. No tool writes memory, and memory is never sent to a model: the model sees only the question and the
 * tool catalog. Every key is validated; the stored record per user is size-capped and can be deleted at any time.
 */
import { z } from "zod";

const sym = z.string().regex(/^[A-Za-z0-9._-]{1,16}$/);
export const preferencesSchema = z
  .object({
    /** Used for wording of risk warnings only; never changes limits. */
    riskTolerance: z.enum(["low", "medium", "high"]).optional(),
    /** Borrowing offers above this APR are flagged. */
    maxBorrowAprBps: z.number().int().min(0).max(1_000_000).optional(),
    /** Refinancing options whose extension costs more than this APR are refused. */
    maxRefinanceAprBps: z.number().int().min(0).max(1_000_000).optional(),
    /** Assets the user wants news and moves for. */
    watchlist: z.array(sym).max(20).optional(),
    /** Free text shown back to the user only. Never sent to a model, never interpreted. */
    note: z.string().max(280).optional(),
  })
  .strict();
export type Preferences = z.infer<typeof preferencesSchema>;
export const PREFERENCE_KEYS = Object.keys(preferencesSchema.shape) as (keyof Preferences)[];
/** Per-user cap on the serialized record. */
export const MEMORY_MAX_BYTES = 2048;

export interface MemoryRecord {
  preferences: Preferences;
  updatedAt: number;
}
export interface MemoryStore {
  get(user: string): Promise<MemoryRecord | undefined>;
  put(user: string, r: MemoryRecord): Promise<void>;
  delete(user: string): Promise<void>;
}
export class InMemoryMemoryStore implements MemoryStore {
  private m = new Map<string, MemoryRecord>();
  constructor(private readonly maxUsers = 100_000) {}
  async get(u: string) {
    const r = this.m.get(u);
    return r && structuredClone(r);
  }
  async put(u: string, r: MemoryRecord) {
    if (!this.m.has(u) && this.m.size >= this.maxUsers) throw new Error("memory store is full");
    this.m.set(u, structuredClone(r));
  }
  async delete(u: string) {
    this.m.delete(u);
  }
  snapshot(): Record<string, MemoryRecord> {
    return Object.fromEntries(this.m);
  }
  static restore(s: Record<string, MemoryRecord>, maxUsers?: number) {
    const st = new InMemoryMemoryStore(maxUsers);
    for (const [u, r] of Object.entries(s)) {
      const p = preferencesSchema.safeParse(r?.preferences);
      if (p.success) st.m.set(u, { preferences: p.data, updatedAt: Number(r.updatedAt) || 0 });
    }
    return st;
  }
}

export class AgentMemory {
  constructor(
    private readonly store: MemoryStore,
    private readonly now: () => number = () => Date.now(),
  ) {}
  async get(user: string): Promise<Preferences> {
    return (await this.store.get(user))?.preferences ?? {};
  }
  /** Merge a user-written patch. `null` for a key removes it. Throws on invalid keys/values or oversize. */
  async set(user: string, patch: unknown): Promise<Preferences> {
    const raw = z.record(z.string(), z.unknown()).parse(patch);
    const removals = Object.keys(raw).filter((k) => raw[k] === null);
    const sets = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== null));
    for (const k of removals)
      if (!PREFERENCE_KEYS.includes(k as keyof Preferences)) throw new Error(`unknown key ${k}`);
    const valid = preferencesSchema.parse(sets);
    const merged: Record<string, unknown> = { ...(await this.get(user)), ...valid };
    for (const k of removals) delete merged[k];
    const prefs = preferencesSchema.parse(merged);
    if (new TextEncoder().encode(JSON.stringify(prefs)).length > MEMORY_MAX_BYTES)
      throw new Error(`memory is limited to ${MEMORY_MAX_BYTES} bytes`);
    if (!Object.keys(prefs).length) await this.store.delete(user);
    else await this.store.put(user, { preferences: prefs, updatedAt: this.now() });
    return prefs;
  }
  /** Delete some keys, or everything when `keys` is omitted. */
  async forget(user: string, keys?: string[]): Promise<Preferences> {
    if (!keys) {
      await this.store.delete(user);
      return {};
    }
    return this.set(user, Object.fromEntries(keys.map((k) => [k, null])));
  }
}
