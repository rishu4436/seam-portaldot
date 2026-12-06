# SEAM 2.0 repository audit

Audited 2026-12-06 (IST) at `main` commit `7dbf91c` ("fix: normalize maintainer labels and refresh the pitch deck"),
repository `rishu4436/seam-portaldot` (verified against the local Git remote; the repo was deleted and restored from
GitHub's 90-day retention on 2026-12-06 and is public). 475 commits, 78 branches.

## Baseline (before any SEAM 2.0 change)

| Check            | Command                       | Result                                                                                                                                                                                                                     |
| ---------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Install          | `npm ci`                      | OK                                                                                                                                                                                                                         |
| Lint             | `npm run lint`                | OK, 0 warnings                                                                                                                                                                                                             |
| Build            | `npm run build`               | OK                                                                                                                                                                                                                         |
| Unit/integration | `npm test`                    | 2,129 passed, 13 skipped, 0 failed (compiler 359, policy 452, sdk 478, chain 435 + 13 skipped, defi 29, console 376)                                                                                                       |
| Control plane    | `npm run test:control-plane`  | 13/13 passed                                                                                                                                                                                                               |
| Dependency audit | `npm audit --audit-level=low` | **failing**: 4 advisories published after the last green CI (cross-spawn critical; minimatch, ws, viem->ws high). CI would be red on this step. Fixed on `seam2/foundation` (lockfile fixes, `ws` 8.23.1, `viem` 2.58.10). |

The historical claim of "1,429 passing tests at a958d951" refers to an older commit that exists in history; today's
suite is larger (2,129). The "17 successful V3 transactions + one deliberate rollback" claim matches
`evidence/testnet-v3/README.md` (18 finalized transactions on 2026-10-19 including the rollback run) and later
wallet-signed native swaps in `docs/live-qa-2026-11-06.md`.

## What exists (SEAM 1.x execution kernel)

| Area                                                                                                  | Where                                        | State                                                           |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------------- | --------------------------------------------------------------- |
| Manifest + deterministic digest                                                                       | `packages/sdk`                               | Implemented, tested                                             |
| Runtime-aware compiler (7 action kinds, atomic/sequential plans)                                      | `packages/compiler`                          | Implemented, tested, V3-verified for the kinds listed in README |
| Policy engine, runtime lock, approval binding, per-step submit gate                                   | `packages/policy`                            | Implemented, tested (452 tests incl. adversarial)               |
| Chain adapter: discovery, preflight, signed dry run, signing handoff, submit, finality, resilient RPC | `packages/chain`                             | Implemented, tested, used on V3                                 |
| Native V3 DEX swaps (AssetConversion)                                                                 | `packages/chain/src/native-swap.ts`, console | Wallet-signed swaps finalized on V3                             |
| EVM DeFi market/vault route (Revive)                                                                  | `packages/defi`, `contracts/defi`            | Local + reviewed V3 setup; no yield strategy; not audited       |
| Browser console (React/Vite)                                                                          | `packages/console`                           | Live at seam-portaldot.vercel.app                               |
| Control plane (evidence vault, backups, runtime monitor)                                              | `services/control-plane`                     | Railway-hosted (per docs)                                       |
| CI                                                                                                    | `.github/workflows/ci.yml`, `e2e.yml`        | install, audit, lint, format, build, tests, pack smoke          |

### Specific items the master prompt asked to check

- **Fresh-plan recompilation before signing / binding policy to exact transaction:** present. Approvals bind plan,
  policy, preflight and envelope (`approvalHash`); the submit gate decodes signed bytes and compares them with approved
  calls (`packages/policy` plan-bytes gate tests).
- **Runtime upgrades between simulation and signing:** runtime lock (raw or layout hash) re-checked at the gate; native
  swaps pin spec 3002 and the reviewed layout hash and refuse otherwise.
- **Unverified sequential effects / Revive outcomes:** a `revive.call` without an emitted event stays `unknown`, never
  success (documented limitation of V3).
- **Cross-VM atomicity:** not shown; documented as not verified.
- **Historical receipts marked not verified:** retained and labeled in `evidence/`.
- **Offline runtime guard limitations:** documented in `docs/runtimeguard.md`.
- **SDK distribution:** packages are not published to npm; `npm run smoke:pack` proves an outside app can install the
  packed tarballs.

## Gaps against the SEAM 2.0 master prompt (at audit time)

Nothing below existed before this branch except where noted.

| Spec phase                              | Gap                                                                                                                                                                     |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ph.4 required docs                      | SEAM_2_AUDIT, BUILD_STATE, CAPABILITY_MATRIX, ROADMAP, SECURITY_MODEL, DECISIONS, PORTALDOT_INFRASTRUCTURE_AUDIT, TESTNET_EVIDENCE, API_INTEGRATIONS, AGENTS.md missing |
| Ph.6 market intelligence                | No CoinGecko/CMC integration, no asset identity registry, no indicators                                                                                                 |
| Ph.7 portfolio                          | No portfolio accounting, P&L or stress tests (console shows balances only)                                                                                              |
| Ph.8–12 trade/earn/credit/RWA/liquidity | Only native swaps + one test market/vault; no credit math, yield math, refinance, IL calculators, P2P credit, RWA research                                              |
| Ph.13 Shield                            | Transaction protection exists in the kernel; no position monitoring, approval management or adapter kill switch                                                         |
| Ph.14 Financial Engine                  | No financial intent schema or intent pipeline (Manifests are call-level, not objective-level)                                                                           |
| Ph.15–16 strategies/marketplace         | None                                                                                                                                                                    |
| Ph.17 agent                             | None (no AI provider abstraction, no action guard)                                                                                                                      |
| Ph.18 bridge                            | None (Bridge Zero not verified)                                                                                                                                         |
| Ph.19 notifications                     | None                                                                                                                                                                    |
| Ph.20 adapter framework                 | Chain adapter exists for Portaldot; no protocol adapter interface, capability states or registry                                                                        |
| Ph.21 security                          | Strong execution-side security; no wallet sign-in (SIWE-style) for a multi-user app                                                                                     |
| Ph.24 ops                               | Control plane exists; no worker for automation, no DB-backed multi-user API                                                                                             |
| Ph.25 tests                             | No browser E2E for new modules (none exist yet)                                                                                                                         |
| Ph.3 web app                            | Console is a single workspace, not the Overview/Markets/Trade/... app the spec describes                                                                                |

## Local checkouts

About 55 older checkouts under `/workspace/seam*` on the build machine show 60 commits "not on remote", an artifact of
stale remote-tracking refs from before the deletion; they need `git fetch` against the restored repo before any of that
work can be judged. Five have uncommitted changes and five standalone pre-monorepo repos have unpushed commits. Nothing
from them was merged.
