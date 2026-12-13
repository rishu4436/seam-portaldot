// Keep the theme preference independent of the execution, signing and recovery dependencies.
/** Minimal Storage (browser storage in the app; an in-memory fake in tests). */
export interface KV {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
}

/** window.localStorage when available (browser), else undefined (nothing persisted). */
export function browserKV(): KV | undefined {
  try {
    return typeof window !== "undefined" ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}
