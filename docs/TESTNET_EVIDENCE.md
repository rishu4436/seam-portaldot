# Testnet evidence

Earlier runs (2026-10-19 funded run, console runs, native swaps) are indexed in `docs/evidence-manifest.md` and
`evidence/testnet-v3/README.md`. This file records SEAM 2.0 runs.

## 2026-12-06: Financial Engine + native DEX adapter (Portaldot V3 testnet, spec 3002)

Command: `SEAM_SIGNER=<keystore> SEAM_SIGNER_PASSWORD=… node packages/protocol-adapters/scripts/v3-engine-swap.mjs --submit [--reverse --amount N]`
Public test wallet: `5ExjaoAwuDG42GbnX6GQBdhNugSv59nXj2HKiUXoS7qkhFV1`. Asset: DUCAT (asset 8801000, 10 decimals).
Each run: `seam.intent/v1` intent -> validate -> plan (live quote, exact min output) -> recheck -> registry policy
(TESTNET_VERIFIED + target allow-list + spend cap) -> approval bound to intent and plan digests -> revalidation
(runtime, network, quote age, fees) -> spend ledger reservation -> sign -> signed bytes compared with the request ->
signed recheck + `system_dryRun` -> one broadcast -> finality -> `verifyNativeSwap` (SwapExecuted event and amounts).

| Run                                                   | Tx hash                                                              | Block                      | Result              | Observed balance change                                                            |
| ----------------------------------------------------- | -------------------------------------------------------------------- | -------------------------- | ------------------- | ---------------------------------------------------------------------------------- |
| tPOT -> DUCAT, 0.05 tPOT, min out 46.8163290606 DUCAT | `0x50418d2f9440de7c8f2b6a39ac42db4b14d6b8e3e061339000f667446de69a60` | 781118 (`0x4929c518…5fc6`) | SUCCEEDED, verified | tPOT −0.06810313609728 (0.05 in + 0.01810313609728 fee); DUCAT +47.2892212734      |
| DUCAT -> tPOT, 40 DUCAT                               | `0x9a61c6f197d175172241fd98116c37084328c68269705b87c50eea488daffb85` | 781137 (`0xe1f7824f…d395`) | SUCCEEDED, verified | DUCAT −40; tPOT +0.0239527056261 net (0.04205584162581 out − 0.01810313599971 fee) |

Both balance changes reconcile exactly with the verified `actualOut` and `actualFee`.

Free checks recorded in the same evidence files (nothing signed): a stale quote is rejected (`stale`), a quote with a
tampered minimum output is rejected (`invalid-input`), and an intent whose per-execution cap is below the plan amount
ends BLOCKED by the spend ledger before signing. A dry run (no broadcast) is kept as `engine-swap-forward-dry-*.json`.

Files: `evidence/testnet-v3/seam2/engine-swap-forward-1796576720.json`, `engine-swap-reverse-1796576829.json`.
Explorer: `https://node-console.portaldot.dev/#/explorer/query/<block hash>`.
