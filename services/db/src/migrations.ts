/**
 * Forward-only schema migrations. Each runs once, inside a transaction, under a cluster-wide
 * advisory lock so several API/worker processes starting together cannot race.
 * Never edit a released migration; add a new one.
 */
import type { Db } from "./pool.js";

export interface Migration {
  id: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    id: 1,
    name: "core",
    sql: `
CREATE TABLE seam_users (
  id text PRIMARY KEY,
  created_at bigint NOT NULL,
  last_seen_at bigint NOT NULL
);
CREATE TABLE seam_auth_nonces (
  nonce text PRIMARY KEY,
  address text NOT NULL,
  expires_at bigint NOT NULL,
  used_at bigint
);
CREATE INDEX seam_auth_nonces_exp ON seam_auth_nonces (expires_at);
CREATE TABLE seam_sessions (
  sid text PRIMARY KEY,
  user_id text NOT NULL,
  scope text NOT NULL,
  issued_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  revoked_at bigint
);
CREATE INDEX seam_sessions_user ON seam_sessions (user_id);
CREATE TABLE seam_intents (
  user_id text NOT NULL,
  id text NOT NULL,
  digest text NOT NULL,
  body jsonb NOT NULL,
  created_at bigint NOT NULL,
  PRIMARY KEY (user_id, id)
);
CREATE TABLE seam_spend_ledger (
  idempotency_key text PRIMARY KEY,
  strategy_id text NOT NULL,
  amount numeric(78,0) NOT NULL,
  at bigint NOT NULL,
  status text NOT NULL CHECK (status IN ('reserved','committed','released')),
  updated_at bigint NOT NULL
);
CREATE INDEX seam_spend_ledger_strategy ON seam_spend_ledger (strategy_id);
CREATE TABLE seam_agent_memory (
  user_id text PRIMARY KEY,
  record jsonb NOT NULL,
  updated_at bigint NOT NULL
);
CREATE TABLE seam_documents (
  name text PRIMARY KEY,
  body jsonb NOT NULL,
  version bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE TABLE seam_jobs (
  id uuid PRIMARY KEY,
  key text NOT NULL UNIQUE,
  kind text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','running','succeeded','dead','cancelled')),
  run_at bigint NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL,
  lease_owner text,
  lease_token uuid,
  lease_until bigint,
  last_error text,
  result jsonb,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX seam_jobs_due ON seam_jobs (status, run_at);
CREATE TABLE seam_execution_claims (
  effect_key text PRIMARY KEY,
  job_key text,
  owner text NOT NULL,
  claimed_at bigint NOT NULL,
  outcome jsonb
);
CREATE TABLE seam_worker_heartbeats (
  worker_id text PRIMARY KEY,
  started_at bigint NOT NULL,
  last_beat bigint NOT NULL,
  info jsonb NOT NULL
);
CREATE TABLE seam_chain_cursors (
  stream text PRIMARY KEY,
  finalized_block bigint NOT NULL,
  finalized_hash text,
  updated_at bigint NOT NULL
);
CREATE TABLE seam_chain_events (
  event_key text PRIMARY KEY,
  stream text NOT NULL,
  chain_id text NOT NULL,
  block_number bigint NOT NULL,
  block_hash text NOT NULL,
  tx_hash text,
  log_index integer NOT NULL,
  contract text,
  topics jsonb NOT NULL,
  data text NOT NULL,
  abi_version text,
  status text NOT NULL CHECK (status IN ('provisional','finalized','orphaned')),
  first_seen_at bigint NOT NULL,
  finalized_at bigint
);
CREATE INDEX seam_chain_events_stream ON seam_chain_events (stream, block_number);
`,
  },
];

const LOCK_ID = 7_420_420_777; // arbitrary, fixed: "SEAM migrations"

/** Apply pending migrations. Returns the ids applied by this call. */
export async function migrate(db: Db, migrations: Migration[] = MIGRATIONS): Promise<number[]> {
  return db.tx(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock($1)", [LOCK_ID]);
    await c.query(
      "CREATE TABLE IF NOT EXISTS seam_schema_migrations (id integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const done = new Set(
      (await c.query<{ id: number }>("SELECT id FROM seam_schema_migrations")).rows.map(
        (r) => r.id,
      ),
    );
    const applied: number[] = [];
    for (const m of [...migrations].sort((a, b) => a.id - b.id)) {
      if (done.has(m.id)) continue;
      await c.query(m.sql);
      await c.query("INSERT INTO seam_schema_migrations (id, name) VALUES ($1, $2)", [
        m.id,
        m.name,
      ]);
      applied.push(m.id);
    }
    return applied;
  });
}
