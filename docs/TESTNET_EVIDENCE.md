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

## 2026-12-07 00:31–00:47 IST: SeamP2PCredit deployment and three lifecycles (Portaldot V3 testnet, spec 3002)

Command: `SEAM_SIGNER=<keystore> SEAM_SIGNER_PASSWORD=… node packages/credit/scripts/v3-credit-lifecycle.mjs --phase <p> --submit --cap-tpot 195`.

The sr25519 account signs through the SEAM engine (compile → preflight → policy with a contract and selector
allowlist → signed dry-run gate → submit). The second party is a box-local EVM key that sends over the Ethereum
JSON-RPC. Revive receipts read `not_verified`, so each outcome is checked independently: contract events, `loan()`
read-back, and asset balances of all three parties before and after. Assets: principal 806707 and collateral 806708
(SEAM test assets, 0 decimals, no value).

**Deploy.** tx `0xdd367dcae38346c6d020295da0693f3b91932c0d5b864dfd52c2fbc01eafe3f3`, block 782270, address
`0x635c63e571ed25dd498582cf3a7b6e6214616764`. The on-chain runtime equals the build (keccak `0xd78372fd…c1b4`).
Cost: 136.68 tPOT of storage deposit. File: `credit-deploy-1796583704.json`.

| Lifecycle                                                          | Transactions (block)                                                                                                                                                                                                                                             | Result                                                                                                                    |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| A. request → take → partial → full repay                           | approve `0x9a7edce5…49fb` (782325), open `0xbe9a4d08…ee97` (782331), lender approve `0x05a50bb3…6f28` (782336), take `0x9031bf63…535b` (782340), approve `0x4fc15b30…991d` (782346), repay 400 `0xf9ff6d71…f892` (782352), repay rest `0xa6b840c9…4f7c` (782358) | Loan 1 `repaid`; repaid 1025 = 1000 + 25 interest (overpay capped); collateral returned; reconciled. sr25519 −11.656 tPOT |
| B. offer (sr25519 lender) → EVM borrower accepts → default → claim | approve `0xa8d59f48…e237` (782376), open offer `0x58e08295…8ae3` (782384), EVM approve `0x59c90c1e…25ec` (782388), accept `0xc060fa5c…b297` (782392), claim `0xc1b9a4cc…3196` (782408)                                                                           | Loan 2 `defaulted`; lender −500 principal +800 collateral; reconciled. sr25519 −7.768 tPOT, EVM key −0.033 tPOT           |
| C. request → cancel                                                | approve `0xecdce2e3…8038` (782418), open `0x2ecb41e5…25fe` (782423), cancel `0xc0fbd21d…ca5a` (782429)                                                                                                                                                           | Loan 3 `cancelled`; collateral returned; reconciled. sr25519 −7.768 tPOT                                                  |

Negative probes run against the live contract before or after each step (eth_call, nothing signed): self-take →
`SELF_LOAN`; claim before activation → `WRONG_STATE`; claim before maturity → `NOT_YET_CLAIMABLE`; claim by the borrower
or after maturity by a non-lender → `NOT_PARTY`; accept without a collateral approval → `TOKEN_CALL_FAILED`; repay after
default and take after cancel → `WRONG_STATE`; cancel by a non-opener → `NOT_PARTY`. The SEAM policy refuses a
credit call whose selector is not on the allowlist (`selector_allowed`), before anything is signed.

The ≈7.77 tPOT net per loan is storage that stays reserved (the loan's first two words remain as an on-chain
record) plus fees. Credit spend in total: 170.07 tPOT of the 200 tPOT cap (deploy 136.68, setup and lender funding
6.1, lifecycles 27.2, earlier increments 0.16).

## 2026-12-07 01:30–01:36 IST: Paper-trading price feed (read-only, Portaldot V3 testnet)

Command: `node services/worker/scripts/v3-paper-feed.mjs --minutes 6 --bar 60 --every 15`. Nothing is signed or spent.

The worker's `PaperFeed` read the DUCAT (asset 8801000) native-DEX mid price in tPOT 20 times over blocks
#782848–#782907:

- 17 samples accepted, all at 0.001055471214434829 tPOT per DUCAT. The pool was untouched, so the bars are flat.
- 3 samples failed (the public node intermittently returned no pool under rate limiting). They were counted as
  failures; no price was guessed.
- 6 one-minute bars closed. Five went to a live paper session of a DUCAT DCA strategy (4 paper fills). The first bar
  had opened before the session started, so the marketplace refused it, as no backfill is allowed.

File: `evidence/testnet-v3/seam2/paper-feed-1796587547.json` (every sample with block, reserves and `priceWad`; feed
stats; the paper session's bars and result).

## 2026-12-07 08:58–09:50 IST: KVM/KASM verification, refinancing, ERC-20 precompile, Earn (Portaldot V3 testnet, spec 3002)

See `evidence/testnet-v3/CHAIN_EVIDENCE_REPORT_v1.md` and `docs/PORTALDOT_KVM_KASM_COMPATIBILITY.md`. Highlights:

- Genuine refinancing of a SeamP2PCredit loan (L4 → L5, maturity +3786 s, both repaid), 13 finalized txs, 15.668 tPOT net.
- ERC-20 precompile write surface (approve / transferFrom / transfer / type-2 tx), reconciled with Assets storage at every step.
- KASM: ink! 5.1.1 / cargo-contract 5.0.3 builds, plus a live upload/remove cycle. A full instance lifecycle with rollback,
  OutOfGas, duplicate rejection, terminate and deposit refunds ran on a hand-written host-API probe.
- Finding: eth_getLogs misses events from Substrate-origin revive calls (6 of 8 credit events). SEAM merges `Revive.ContractEmitted`.
- Earn: nomination pool join and unbond verified (unbonding 672 eras ≈ 168 days).

## 2026-12-13 15:00–15:10 IST: spec 3003 deposits, ink! KASM lifecycle, Earn (Portaldot V3 testnet, spec 3003)

- Deposit cut measured: a salted Counter-sized Solidity contract `instantiate_with_code` cost **8.9919 tPOT**
  (code 5.148 + contract 3.8439, plus a minted 0.1 ED; equal to the dry run). Tx `0xc9d5db8cb856ae6b4a02d4852df1626119c3e3dda7f6d1979115264f10317c44`
  (#876793). On spec 3002 a Counter cost 52.05. Fit: ≈1.29 tPOT + 0.0156 tPOT per code byte. Evidence: `seam2/deposit-measure-1797154148.json`.
- ink! seam_flipper full lifecycle (instantiate, flip + event topic, Err / trap rollback, OutOfGas, unauthorized,
  terminate, remove_code): `kasm/kasm-lifecycle-1797154357.json`. Net 0.4386 tPOT; every deposit was returned.
- Earn: a fresh key joined nomination pool 1 (1 tPOT) and unbonded: `earn/nomination-pool-1797154678.json`. The SEAM
  wallet could not re-bond while fully unbonding (FullyUnbonding).

## 2026-12-13 16:40–16:45 IST: in-app Earn path (Portaldot V3 testnet, spec 3003)

Code: `packages/chain/src/native-earn.ts` (pool and position reads, five call builders, pre-sign check), the app view
`packages/console/src/app/views/Earn.tsx`. Scripts: `packages/chain/scripts/earn/v3-earn-read.mjs` (read-only) and
`v3-earn-app-path.mjs` (the app's helpers with a keyring signature in place of a browser wallet).

- Live read (no spend): `earn/earn-read-1797160363.json`: the one pool (#1, Open, 8 members, 200,000 tPOT bonded, commission
  100%), minimum join 1 tPOT, bonding 672 eras ≈ 168 days (from chain constants), era 245.
- Live app path with a fresh key `5GQsdXYrNPne8zKoWur4tx5tuZUzwry4TqQHagF3Hdt6tarD`: SEAM's pre-sign check refused claim,
  withdraw and a below-minimum join (no transaction), then `join` (1 tPOT, `0x375221a3…f6e5`) and `unbond`
  (`0x92afea64…bf06`) were prepared, signed, verified against the request, dry-run and submitted once each:
  `earn/earn-app-path-1797160347.json`. The unbonding chunk appeared at era 917 (era 245 + 672) as not withdrawable;
  SEAM then blocks bond / compound / claim for the fully unbonded member.
- FINDING: a member with 0 points cannot bond_extra or claim: the signed dry run fails with
  `nominationPools.FullyUnbonding` (nothing was submitted). SEAM's pre-sign check blocks it and the app explains it.
- FINDING: pool #1's commission is 1,000,000,000 ppb (100%), so members earn no rewards from it; the app shows it with a warning.
- Spend: join 1 tPOT (locked: now unbonding until era 917) + two fees (~0.027 tPOT) + 2.5 tPOT moved to the new key (1.47 tPOT
  still free there). The failed first attempt with the first fresh key was refused by the dry run: 0 spent.
- Browser E2E with a mocked chain (real spec 3002 metadata, `tests/e2e-app/earn-chain.mjs`): join below the minimum refused
  before the wallet, a valid join, a failed signed dry run (not submitted), partial unbond with its unlock era, withdraw after
  the era passes; 4 wallet signatures, 3 submits.
