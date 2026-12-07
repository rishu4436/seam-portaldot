/**
 * Durable JSON document store: the whole document is written to a temp file, fsynced and
 * renamed over the original, so a crash leaves either the old or the new state, never a torn file.
 */
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

/** What stateful worker components need from a document (file JsonDocument or Postgres PgDocument). */
export interface DocLike<T> {
  get(): T;
  update<R>(change: (doc: T) => R): R;
}

export class JsonDocument<T> implements DocLike<T> {
  private value: T;

  constructor(
    private readonly path: string,
    initial: () => T,
    private readonly revive: (raw: unknown) => T = (raw) => raw as T,
  ) {
    mkdirSync(dirname(path), { recursive: true });
    let raw: string | undefined;
    try {
      raw = readFileSync(path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    this.value = raw === undefined ? initial() : this.revive(JSON.parse(raw));
  }

  get(): T {
    return this.value;
  }

  /** Apply a change and persist it before returning. */
  update<R>(change: (doc: T) => R): R {
    const result = change(this.value);
    const tmp = `${this.path}.${process.pid}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(
        fd,
        JSON.stringify(this.value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
      );
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.path);
    return result;
  }
}
