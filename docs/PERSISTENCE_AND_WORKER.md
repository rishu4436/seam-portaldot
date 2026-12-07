# Persistence, worker and event indexing (SEAM 2.0, platform stream)

Status labels used here: **deployed** (running on the hosted service), **locally verified** (tests on a real
Postgres 17 on the build box and in CI), **testnet-verified** (read against live Portaldot V3), **blocked**.

## PostgreSQL (`services/db`, `@seam/db`)

Enabled when `DATABASE_URL` is set; otherwise the API keeps its previous in-memory behaviour.

| Data                             | Table                                     | Notes                                                                                      |
| -------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------ |
| Users                            | `seam_users`                              | upserted at sign-in (`last_seen_at`)                                                       |
| Sign-in nonces                   | `seam_auth_nonces`                        | single use by one atomic `UPDATE … WHERE used_at IS NULL`; address bound; expiring         |
| Sessions                         | `seam_sessions`                           | every token must have a live row; logout revokes in the DB, so it applies to all instances |
| Financial intents                | `seam_intents`                            | every query is filtered by `user_id`                                                       |
| Spend ledger (caps, idempotency) | `seam_spend_ledger`                       | `numeric(78,0)` amounts; hydrated cache + ordered writes; `flush()` before acknowledging   |
| Agent memory                     | `seam_agent_memory`                       | user-written preferences only                                                              |
| Strategy marketplace             | `seam_documents` (`strategy-marketplace`) | versioned document, optimistic concurrency (a stale writer is refused, never overwrites)   |
| Orders / paper feed (worker)     | `seam_documents` via `PgDocument`         | `OrderKeeper` and `PaperFeed` accept `doc:`                                                |
| Jobs                             | `seam_jobs`                               | see below                                                                                  |
| Execution claims                 | `seam_execution_claims`                   | durable once-only gate for side effects                                                    |
| Worker heartbeats                | `seam_worker_heartbeats`                  |                                                                                            |
| Chain cursors / events           | `seam_chain_cursors`, `seam_chain_events` | §37.6                                                                                      |

Migrations are forward-only, run in one transaction under `pg_advisory_xact_lock`, recorded in
`seam_schema_migrations` (concurrent starts tested). Connection strings come only from the environment and are never
logged (`safeLabel` prints host/db only). Hosting: Neon free tier project `seam-portaldot` (`aws-ap-southeast-1`,
Postgres 17, database `seam`); the URL is stored only in the Render service environment.

## Worker (`services/worker`)

- `PgJobQueue`: `INSERT … ON CONFLICT (key) DO NOTHING` dedupe; claims with `FOR UPDATE SKIP LOCKED` so two workers
  never claim one job; `heartbeat`/`complete`/`fail` are fenced by the lease token, so a worker whose lease expired
  cannot overwrite the run that recovered its job; capped exponential backoff; dead letter.
- `onceOnly(claims, …)`: before a handler runs, a row in `seam_execution_claims` is written. If the row already exists
  (a crashed earlier attempt, or another worker), the job is **not executed again**; it is acknowledged with
  `needsReconciliation`. A failure the handler marks retryable (nothing reached the chain) releases the claim.
- `WorkerRuntime`: migrations, job loop, indexers, heartbeats. DB-frugal (sleeps until the next due job, bounded by
  `SEAM_WORKER_IDLE_MS`) so free serverless Postgres can scale to zero. Runs inside the API web service when
  `SEAM_WORKER=1` (Render free plan has no background workers). `scripts/run-worker.mjs` runs it standalone.

Tests on a real Postgres (locally verified, also in CI with a `postgres:17` service):

- two concurrent runtimes, 20 jobs: each job claimed once, 20 execution claims, `attempts = 1` everywhere;
- `SIGKILL` of a worker **process** mid-job: the lease expires, a new process recovers the job (`attempts = 2`,
  `lastError = lease expired`), the execution claim makes it acknowledge `needsReconciliation` instead of running the
  effect a second time (one claim row);
- graceful `SIGTERM` restart keeps pending work.

## Event indexing (§37.6)

Two indexers share `ChainEventStore` (events + cursor committed in one transaction; the cursor only advances from the
value the indexer started with, so two indexers cannot double-advance; event key = chain + block hash + index).

- `KvmLogIndexer`: `eth_getLogs` in bounded ranges up to the `finalized` block tag (verified on V3: it is 2 blocks
  behind `latest` and matches Substrate finality), gap backfill, best-block events stored as `provisional` and turned
  `orphaned` when finality picks another block, `RecoveryRequiredError` if a stored finalized hash changes or the chain
  id differs.
- `SubstrateEventIndexer`: finalized `System.Events`, `Revive.ContractEmitted` only for watched contracts, keeps the
  extrinsic phase (`ext:<block>-<index>`) and event index, genesis check every tick.

**Testnet finding (2026-12-07, testnet-verified):** on Portaldot V3, `eth_getLogs` returns only logs of
`revive.ethTransact` transactions. Logs emitted during Substrate-signed `revive.call` extrinsics exist only as
`Revive.ContractEmitted` in `System.Events`, and `eth_getTransactionReceipt` returns `null` for those extrinsic hashes.
For the SEAM credit contract (blocks 782270+), `eth_getLogs` returned 2 events, `System.Events` 10
(`evidence/testnet-v3/indexing/2026-12-07-credit-events-eth-vs-substrate.json`). SEAM therefore treats the Substrate
stream as authoritative for settlement evidence; the eth stream is kept for cross-checking ethTransact activity.

## Hosted caveats (free tier)

- Render free web services sleep after ~15 minutes without traffic; the in-process worker stops with them and, on the
  next wake, backfills every finalized block it missed (that is what the durable cursor is for). All free services in
  the Render workspace share 750 instance-hours a month (this workspace has five), so the keepalive workflow wakes the
  API only every 3 hours. Continuous monitoring needs a paid instance (Render Starter web service, or a Starter
  background worker running `scripts/run-worker.mjs`).
- Neon free compute scales to zero after 5 minutes idle; the first query after that takes a few seconds.
