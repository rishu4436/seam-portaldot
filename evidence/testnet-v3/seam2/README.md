# SEAM 2.0 testnet evidence (Portaldot V3)

Produced by `packages/protocol-adapters/scripts/v3-engine-swap.mjs`, which runs a `seam.intent/v1` intent through the
Financial Engine (`@seam/intents`) with the registered Portaldot native DEX adapter (`@seam/protocol-adapters`), which
wraps the reviewed `@seam/chain` native swap code. Files hold sanitized data only: no keys, passwords or seeds.

Network: Portaldot V3 testnet, genesis `0xd4f9acbc…83bd`, runtime `portaldot-v3` spec 3002, tPOT has 14 decimals.

| File                                       | What it shows                                                                        | Tx hash / block                                                                 |
| ------------------------------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `engine-swap-forward-dry-1796576637.json`  | full pipeline without broadcast; signed dry run ok                                   | none                                                                            |
| `engine-swap-forward-1796576720.json`      | 0.05 tPOT → DUCAT (asset 8801000), finalized and re-read: tPOT −0.0681, DUCAT +47.29 | `0x50418d2f9440de7c8f2b6a39ac42db4b14d6b8e3e061339000f667446de69a60` / #781118 |
| `engine-swap-reverse-1796576829.json`      | 40 DUCAT → tPOT, finalized and re-read: tPOT net +0.02395                            | `0x9a61c6f197d175172241fd98116c37084328c68269705b87c50eea488daffb85` / #781137 |

| `shield-liquidity-1796580052.json`         | Shield blocks an unlimited approval; bounded approval discovered then revoked; add/remove liquidity with LP read back | `0x881f5962…abc1` #781633, `0xd69d69cb…57be` #781639, `0xdde02cfb…d4d9` #781649, `0x72f0dc23…9150` #781658 |

| `orders-1796580713.json`                   | OrderKeeper: limit buy filled via the engine with a limit-derived minimum output; low limit and stop stay open; alert-only order notifies | `0x3adaac9d2b89eb946662bb0873d2692b8195a3105f46721c049b67783b159f42` / #781765 |

Each run also records negative checks performed against the live chain before signing: a stale quote is rejected, a
tampered quote (changed minimum output) is rejected by plan-digest revalidation, and a plan above the intent's spend
cap ends in `BLOCKED` without a signature.

Reproduce (testnet only, spend-capped):

```bash
SEAM_SIGNER=<keystore path> SEAM_SIGNER_PASSWORD=... \
  node packages/protocol-adapters/scripts/v3-engine-swap.mjs --submit --amount 5000000000000 --cap-tpot 0.2   # 0.05 tPOT in base units
```

Limitations: a single pool and small amounts; the DUCAT pool's price is not an external market price.

| File                                         | What it shows                                                                         | Tx / block                                                               |
| -------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `credit-setup-*.json`, `credit-presim-*.json` | Collateral asset 806708 created, test assets minted, lender funded; approval presimulation | see files                                                                |
| `credit-deploy-1796583704.json`              | SeamP2PCredit deployed; on-chain runtime equals build                                 | `0xdd367dcae38346c6d020295da0693f3b91932c0d5b864dfd52c2fbc01eafe3f3` / #782270 |
| `credit-request-lifecycle-1796584232.json`   | Request → take → partial + full repay; collateral returned; reconciled                | repay `0xa6b840c9…4f7c` / #782358                                        |
| `credit-offer-default-lifecycle-1796584533.json` | Offer → EVM borrower accepts → default → lender claims collateral; reconciled    | claim `0xc1b9a4cc…3196` / #782408                                        |
| `credit-cancel-lifecycle-1796584659.json`    | Request → cancel; collateral returned                                                 | cancel `0xc0fbd21d…ca5a` / #782429                                       |
| `credit-state.json`                          | Script state (contract, EVM party address, runs)                                      | —                                                                        |
| `paper-feed-1796587547.json` | Read-only: live V3 DUCAT/tPOT mid prices → 1-minute bars → paper session (5 bars delivered, no backfill) | blocks #782848–#782907 |
