# @seam/worker

Durable background execution for SEAM 2.0: scheduled intents and other jobs.

- `JobQueue`: file-backed jobs (atomic temp-file + fsync + rename), deduplicated by key, claimed under a lease with a
  fencing token, capped exponential backoff, dead-letter after the last attempt, recovery of expired leases.
- `FileLedgerStore`: persistent store for the `@seam/intents` spend ledger, so caps and idempotency survive restarts.
- `scheduleIntents`: one job per intent schedule slot (`intent:<owner>:<strategy>:<slot>`); revoked or expired intents
  get their pending jobs cancelled.
- `Worker` + `intentHandler`: runs jobs through the Financial Engine. The job key is the run id, so a run retried after
  a crash hits the ledger's duplicate check and is marked `needsReconciliation` instead of spending again. Submissions
  that failed before reaching the chain are retried; policy blocks are not. `halted` stops claims (wire it to
  `AdapterRegistry.killSwitchEngaged`).

Limitations: one host per data directory (the file store is not a distributed lock). A Postgres store with row locks is
needed before running several workers. Execution stages for real signing must be supplied by the host (wallet or
bounded session key); the worker never holds user keys.

```bash
npm run build -w @seam/worker && npm test -w @seam/worker
```
