/**
 * Thin wrapper over a pg Pool: parameterised queries and transactions only (no string-built SQL
 * from user input). The connection string comes from configuration and is never logged.
 */
import pg from "pg";

export type Row = Record<string, unknown>;

export interface Queryable {
  query<R extends object = Row>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: R[]; rowCount: number }>;
}

export interface Db extends Queryable {
  tx<T>(fn: (c: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  /** Host and database name, safe to log (no credentials). */
  readonly label: string;
}

export interface DbOptions {
  /** Postgres search_path (used by tests to isolate schemas). */
  schema?: string;
  max?: number;
  /** Close idle connections quickly so a serverless Postgres (Neon) can scale to zero. */
  idleTimeoutMs?: number;
  statementTimeoutMs?: number;
}

/** host/db label without user or password. */
export function safeLabel(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.port ? ":" + u.port : ""}${u.pathname}`;
  } catch {
    return "postgres";
  }
}

export function createDb(connectionString: string, o: DbOptions = {}): Db {
  if (o.schema && !/^[a-z_][a-z0-9_]{0,62}$/.test(o.schema)) throw new Error("bad schema name");
  const pool = new pg.Pool({
    connectionString,
    max: o.max ?? 5,
    idleTimeoutMillis: o.idleTimeoutMs ?? 10_000,
    connectionTimeoutMillis: 15_000,
    statement_timeout: o.statementTimeoutMs ?? 20_000,
    ...(o.schema ? { options: `-c search_path=${o.schema}` } : {}),
  });
  // An idle client error (e.g. the server closed it while suspending) must not crash the process.
  pool.on("error", () => {});
  const label = safeLabel(connectionString);
  return {
    label,
    async query<R extends object = Row>(sql: string, params?: unknown[]) {
      const r = await pool.query(sql, params as unknown[]);
      return { rows: r.rows as R[], rowCount: r.rowCount ?? 0 };
    },
    async tx<T>(fn: (c: Queryable) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const q: Queryable = {
          async query<R extends object = Row>(sql: string, params?: unknown[]) {
            const r = await client.query(sql, params as unknown[]);
            return { rows: r.rows as R[], rowCount: r.rowCount ?? 0 };
          },
        };
        const out = await fn(q);
        await client.query("COMMIT");
        return out;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/** Postgres returns bigint columns as strings; convert to a safe JS number (ms timestamps, block numbers). */
export function num(v: unknown): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`not a safe integer: ${String(v)}`);
  return n;
}
