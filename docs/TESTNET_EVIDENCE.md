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

## 2026-12-06 23:27–23:30 IST: Shield, approval management and liquidity (Portaldot V3 testnet, spec 3002)

Command: `SEAM_SIGNER=<keystore> SEAM_SIGNER_PASSWORD=… node packages/protocol-adapters/scripts/v3-shield-liquidity.mjs --submit`
Every call was encoded, decoded back from its SCALE bytes (`decodeCallForShield`), analyzed by `@seam/shield`, then
signed through SEAM's signing path (signature verified on assembly), passed a signed `system_dryRun`, the 2 tPOT spend
cap and finality. The delegate was a freshly generated address (only its public key was used).

| Step                                                         | Tx hash                                                              | Block                      | Shield                                  | Verified outcome                                                                                             |
| ------------------------------------------------------------ | -------------------------------------------------------------------- | -------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `Assets.approve_transfer(8801000, delegate, u128::MAX)`      | not signed                                                           | —                          | BLOCK: `UNLIMITED_APPROVAL`             | nothing signed                                                                                               |
| `Assets.approve_transfer(8801000, delegate, 1 DUCAT)`        | `0x881f596297d9639821fa87e7f8ec46b92801fc82f5fc9fc9ae3e35b3b1a3abc1` | 781633 (`0xda2f3326…e270`) | WARN: `UNKNOWN_DELEGATE` (acknowledged) | `Assets.ApprovedTransfer`; approval discovered on chain: amount 10000000000, deposit 0.1 tPOT reserved       |
| `Assets.cancel_approval(8801000, delegate)`                  | `0xd69d69cbc0076005282d42c2a8ceed0175c2c89ed25b39cf538e141a9cd457be` | 781639 (`0xdf102f93…4e86`) | allow                                   | `Assets.ApprovalCancelled`, 0.1 tPOT unreserved; discovery finds no approval                                 |
| `AssetConversion.add_liquidity(Native, DUCAT, 0.05 tPOT, …)` | `0xdde02cfbc06f978f69a2108e3cceb6994ca4f15325e411ed9d77fdf9db61d4d9` | 781649 (`0x75a4dfcd…7e9`)  | allow                                   | `LiquidityAdded`: 0.05 tPOT + 47.510624789 DUCAT -> 1541184437012 LP (token 11); portfolio shows the LP legs |
| `AssetConversion.remove_liquidity(… all LP …)`               | `0x72f0dc230391db8f0262a4cffb9ba850855feef19adaf0632f48d7fe91fe9150` | 781658 (`0x219daf48…7438`) | allow                                   | `LiquidityRemoved`: 0.04999999999994 tPOT + 47.5106247889 DUCAT returned, withdrawal fee 0; LP gone          |

Net change: tPOT −0.07041163393805 = the four fees (0.07041163393799) + 6 plancks of LP rounding; DUCAT −1 base unit
(rounding); reserved unchanged. File: `evidence/testnet-v3/seam2/shield-liquidity-1796580052.json` (dry run:
`shield-liquidity-dry-1796579826.json`).

## 2026-12-06 23:40 IST: Advanced orders via the worker's OrderKeeper (Portaldot V3 testnet, spec 3002)

Command: `SEAM_SIGNER=<keystore> SEAM_SIGNER_PASSWORD=… node packages/protocol-adapters/scripts/v3-orders.mjs --submit`
Prices are executable native-DEX quotes for each order's size (tPOT per DUCAT). Four orders were placed:

| Order                                                    | Result                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. keeper limit buy, 0.03 tPOT, limit = live price + 2 % | Filled once through the Financial Engine: tx `0x3adaac9d2b89eb946662bb0873d2692b8195a3105f46721c049b67783b159f42`, block 781765 (`0xe1a7bb2f…f319`), verified. Floor from the limit price 27.8230261737 DUCAT; bound minimum 28.0956918302; received 28.3794866972 DUCAT. tPOT −0.04810313277727 (0.03 + 0.01810313277727 fee). |
| B. keeper limit buy at half the price                    | Stayed open both rounds; nothing signed                                                                                                                                                                                                                                                                                         |
| C. alert-only take-profit (target already reached)       | Notification "This is an alert, not an executed order"; nothing signed                                                                                                                                                                                                                                                          |
| D. keeper stop-loss at half the price                    | Stayed open; nothing signed                                                                                                                                                                                                                                                                                                     |

The second keeper round did not re-fill order A (status `filled`). A dry run (`orders-dry-1796580575.json`) shows the
same path stopping after a successful signed dry run, with the order kept open because nothing reached the chain.
File: `evidence/testnet-v3/seam2/orders-1796580713.json`.
