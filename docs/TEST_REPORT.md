# SEAM 2.0 test report

Latest run: 2026-12-07 01:40 IST, clean clone of `seam2/strategies` (d6217c5), Node 24.22.1, with the same steps as
`.github/workflows/ci.yml`: audit, lint, format, build, quickstart check, tests, control plane, and pack smoke all
pass. `npm test`: **2,378 passed, 16 skipped, 0 failed**. The first SEAM 2.0 run (2026-12-06, `seam2/foundation`) is
below.

| Step                            | Result                                                             |
| ------------------------------- | ------------------------------------------------------------------ |
| `npm audit --audit-level=low`   | 0 vulnerabilities (after `npm audit fix`, ws 8.23.1, viem 2.58.10) |
| `npm run lint`                  | pass (0 warnings)                                                  |
| `npm run format:check`          | pass                                                               |
| `npm run build`                 | pass                                                               |
| `npm run docs:quickstart-check` | pass                                                               |
| `npm test`                      | 2,261 passed, 15 skipped, 0 failed (14 vitest suites)              |
| `npm run test:control-plane`    | 13 passed                                                          |
| `npm run smoke:pack`            | pass                                                               |

Baseline on `main` before SEAM 2.0 work: 2,129 passed, 13 skipped.

## New suites

| Package                   | Tests               | Notes                                                                                                                                                                                                             |
| ------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@seam/finance`           | 35                  | exact bigint decimals, half-even rounding, credit, yield, IL, refinance, fees, portfolio                                                                                                                          |
| `@seam/market-data`       | 25                  | provider adapters with mocked HTTP, resilience, aggregator, indicators                                                                                                                                            |
| `@seam/intents`           | 37                  | schema, plan binding, spend ledger, engine states, strategies, backtest, agent guard                                                                                                                              |
| `@seam/identity`          | 5                   | real sr25519 and ethereum keys, replay, domain/chain binding, sessions                                                                                                                                            |
| `@seam/notifications`     | 5                   | rules, cooldown, dedup, quiet hours, outbox retries                                                                                                                                                               |
| `@seam/protocol-adapters` | 8 (+2 live, opt-in) | registry promotion gates, kill switch, audit chain, bridge states                                                                                                                                                 |
| `@seam/worker`            | 18                  | durable queue (dedup, leases, fencing, backoff, dead-letter, restart), file ledger, slot scheduler, crash-after-submit never double-spends, kill switch, paper price feed (bars, jump hold, no backfill, restart) |
| `@seam/credit`            | 42                  | Yul contract and Solidity reference run through the same suite on Anvil: lifecycles, adversarial tokens, reentrancy, overflow bounds, deployment pin, refinance steps executed                                    |
| `@seam/strategies`        | 22                  | interpreter (no look-ahead), malicious-strategy review, SEAM-run backtests, forward-only paper, verified live, activation, moderation, ranking                                                                    |
| `@seam/agent`             | 38                  | deterministic router for every example query, tool figures, modes, unsigned repayment, refinancing, memory, news, LLM output rejection, provider request shapes                                                   |
| `@seam/api`               | 14 (was 7)          | real HTTP server: wallet sign-in, replay, CSRF, body limits, per-user intents, calculators, prices, rate limits, credit refinance, agent memory                                                                   |

## Live tests (opt-in)

`npm run test:live-v3` (`SEAM_LIVE_V3=1`) runs the native DEX adapter contract against the public V3 testnet RPC: 2
passed in 46 s. It reads only; it does not sign.

Testnet transactions are listed in `docs/TESTNET_EVIDENCE.md` and `evidence/testnet-v3/seam2/`.

## Not tested

Live CoinGecko/CoinMarketCap/Telegram/CryptoPanic (no credentials), load tests, the consumer app against a hosted API
(no hosting yet).

## Browser E2E

`npm run test:e2e:app`: 11 steps pass in a real headless Chromium against the real API server with fixture data
sources (see `tests/e2e-app/README.md`).
