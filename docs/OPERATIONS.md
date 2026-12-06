# Operations

## Services

| Service                  | Run                                                                                        | Health                     | State                                       |
| ------------------------ | ------------------------------------------------------------------------------------------ | -------------------------- | ------------------------------------------- |
| `services/api`           | `npm run build && npm start -w @seam/api` (env in `services/api/README.md`), or Dockerfile | `GET /v1/health`           | In memory (intents, nonces, sessions)       |
| `services/worker`        | library: `JobQueue`, `Worker`, `OrderKeeper` in a host process                             | queue lists, worker events | JSON files in a data dir (one host per dir) |
| `services/control-plane` | see its README                                                                             | its health route           | SQLite + encrypted S3 backups               |

## Runbooks

- **Kill switch:** call `AdapterRegistry.killSwitch(true, actor, reason)`; workers stop claiming jobs (`halted`), reads
  continue. Release with `killSwitch(false, …)`. Every change is in the hash-chained audit log (`verifyHistory`).
- **Disable one adapter:** `registry.setEnabled(adapterId, network, false, actor, reason)`.
- **Job stuck in `running`:** it is reclaimed after its lease expires; the stale worker cannot complete it (fencing).
- **Run marked `needsReconciliation`:** something may have reached the chain. Look up the tx hash in the job result or
  the evidence, verify with `verifyOutcome`, then update the record by hand. Never re-run blindly.
- **Dead-lettered job:** read `lastError`; fix the cause; enqueue a new job with a new key.
- **Public RPC returns HTTP 503:** reads retry and are labelled incomplete; configure `SEAM_V3_RPC_URL` with a private node.
- **Secrets:** environment only. Rotate `SEAM_SESSION_SECRET` to revoke all sessions.

## Testnet evidence runs

Scripts in `packages/protocol-adapters/scripts/` need `SEAM_SIGNER` (keystore path) and `SEAM_SIGNER_PASSWORD`. Each
refuses mainnet, has a spend cap, dry-runs without `--submit`, and writes sanitized evidence to `evidence/testnet-v3/seam2/`.

## Monitoring (not yet deployed)

Planned: API latency/error rates, queue depth and dead letters, keeper check age, RPC error rate, kill-switch state.
