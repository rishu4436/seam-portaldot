# SEAM 2.0 build state

Statuses: NOT_STARTED, IN_PROGRESS, IMPLEMENTED, LOCAL_VERIFIED, TESTNET_VERIFIED, PRODUCTION_VERIFIED, BLOCKED.
An interface is not evidence that a feature works. Updated 2026-12-06 on branch `seam2/foundation`.

**Overall readiness: development in progress.** The execution kernel and native V3 swaps are testnet-verified; the
new SEAM 2.0 libraries are local-verified (unit tests) and the Financial Engine + native DEX adapter path is
testnet-verified end to end. `services/api` exposes the new libraries over HTTP (in-memory store); it is not deployed.

| Module                                                                    | Package                            | Status                                | Evidence                                                           |
| ------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------- | ------------------------------------------------------------------ |
| Execution kernel (compile, policy, gate, receipts)                        | compiler, policy, chain, sdk       | TESTNET_VERIFIED                      | `evidence/testnet-v3`, README                                      |
| Native V3 swaps (console)                                                 | chain, console                     | TESTNET_VERIFIED                      | `docs/live-qa-2026-11-06.md`                                       |
| Exact financial math (decimals, credit, yield, IL, refinance, fees)       | finance                            | LOCAL_VERIFIED                        | 35 tests                                                           |
| Portfolio valuation, P&L, stress tests                                    | finance                            | LOCAL_VERIFIED                        | 35 tests (shared)                                                  |
| CoinGecko / CoinMarketCap adapters                                        | market-data                        | IMPLEMENTED (mocked HTTP only)        | 25 tests; **BLOCKED on API keys** for live verification            |
| Technical indicators                                                      | market-data                        | LOCAL_VERIFIED                        | indicator tests                                                    |
| Financial intent schema, plan binding, spend ledger                       | intents                            | LOCAL_VERIFIED                        | 37 tests                                                           |
| Financial Engine pipeline                                                 | intents + protocol-adapters        | TESTNET_VERIFIED                      | `evidence/testnet-v3/seam2/engine-swap-*.json` (2 finalized swaps) |
| Strategy graph validation, backtesting                                    | intents                            | LOCAL_VERIFIED                        | tests                                                              |
| AI action guard                                                           | intents                            | LOCAL_VERIFIED                        | tests (no LLM wired)                                               |
| Wallet sign-in challenges, sessions, account linking                      | identity                           | LOCAL_VERIFIED                        | 5 tests with real sr25519/ethereum keys                            |
| Notifications engine                                                      | notifications                      | LOCAL_VERIFIED                        | 5 tests; Telegram/email **BLOCKED on credentials**                 |
| Protocol adapter framework + registry + kill switch                       | protocol-adapters                  | LOCAL_VERIFIED                        | 8 tests                                                            |
| Portaldot native DEX adapter                                              | protocol-adapters                  | TESTNET_VERIFIED                      | live contract test + 2 engine swaps                                |
| V3 portfolio reader (native, Assets, LP legs; tPOT mid-price valuation)   | protocol-adapters, api             | TESTNET_VERIFIED (read-only)          | 4 unit + 1 live test; `GET /v1/portfolio/v3/:address`              |
| Shield transaction analysis (decoded-call checks, block/warn)             | shield, protocol-adapters          | TESTNET_VERIFIED                      | 8 tests; used before signing in `v3-shield-liquidity.mjs`          |
| Approval discovery and revocation (Assets pallet)                         | protocol-adapters                  | TESTNET_VERIFIED                      | approve 0x881f…abc1, cancel 0xd69d…57be                            |
| Liquidity add/remove on native DEX with LP read-back                      | protocol-adapters                  | TESTNET_VERIFIED                      | add 0xdde0…d4d9, remove 0x72f0…9150                                |
| Position risk monitor (HF, depeg, oracle, liquidity, range, pause)        | shield                             | LOCAL_VERIFIED                        | tests; feeds @seam/notifications events                            |
| Advanced orders (limit, stop, TP, trailing, OCO, recurring, TWAP, alerts) | intents, worker, protocol-adapters | TESTNET_VERIFIED (keeper limit buy)   | 7 + 4 tests; fill 0x3ada…9f42; other kinds LOCAL_VERIFIED          |
| Reusable native-DEX engine stages (limit floor support)                   | protocol-adapters                  | TESTNET_VERIFIED                      | used by v3-orders.mjs                                              |
| Bridge state machine                                                      | protocol-adapters                  | LOCAL_VERIFIED (no bridge integrated) | tests; Bridge Zero BLOCKED (unverified)                            |
| P2P fixed-term credit (request/offer, repay, default claim, cancel)       | credit                             | TESTNET_VERIFIED (test assets)        | 37 tests on Yul + reference; 3 V3 lifecycles reconciled            |
| Pooled lending / liquidation / DaaS execution                             | —                                  | NOT_STARTED                           | no verified oracle; DaaS interfaces undocumented                   |
| Perpetuals                                                                | —                                  | NOT_STARTED                           | no verified Portaldot venue                                        |
| RWA                                                                       | —                                  | NOT_STARTED                           | no verified Portaldot RWA asset                                    |
| Consumer web app (Overview, Markets, ...)                                 | —                                  | NOT_STARTED                           | console exists for kernel only                                     |
| API service (sign-in, calculators, intents, prices)                       | services/api                       | LOCAL_VERIFIED                        | 7 HTTP tests on a real server with sr25519 sign-in                 |
| Worker: durable queue, leases, retries, crash recovery, scheduling        | services/worker                    | LOCAL_VERIFIED                        | 10 tests incl. crash-after-submit (no double spend)                |
| Postgres persistence, hosted staging                                      | —                                  | NOT_STARTED                           | needs hosting budget/approval                                      |
| Browser E2E for new modules                                               | —                                  | NOT_STARTED                           |                                                                    |

## Test totals (branch `seam2/foundation`)

See `docs/TEST_REPORT.md` for commands and exact counts.
