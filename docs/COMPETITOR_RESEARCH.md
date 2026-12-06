# Competitor and user-demand research

Researched 2026-12-06 (IST). Figures are as published by the sources on that date; they are not verified by SEAM.

## What users already pay attention to

| Product     | What it does well                                                                                                                                                                        | Source (accessed 2026-12-06)                                                                                                              |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| DeFi Saver  | Automation since 2019: auto-repay/boost, stop-loss/take-profit, trailing stop (Maker), one-click Liquidation Protection launched Aug 10, 2026; 8 protocols, 4 networks; ~$315M automated | defisaver.com/features/automation; help.defisaver.com/automations/liquidation-protection; alearesearch.io (DeFi Saver toolkit newsletter) |
| DeBank      | Deepest EVM position decoding (100+ chains, 1,300+ protocols), bundles, approval revokes, Rabby wallet                                                                                   | coinweb.com DeBank review 2026; otomato.xyz "Best DeFi portfolio trackers in 2026"                                                        |
| Zapper      | Defined the portfolio-dashboard category; **shut down Aug 3, 2026** (site, apps, API)                                                                                                    | kubera.com (Aug 2026 update); otomato.xyz                                                                                                 |
| Otomato     | Positions monitored 24/7 with risk alerts (liquidation, rates, funding, depegs) and event alerts                                                                                         | otomato.xyz                                                                                                                               |
| PortalSwap  | Uniswap V2-style AMM on Portaldot V3 testnet EVM (factory/router/WPOT addresses published), Telegram bot, SS58↔H160 mapper                                                               | portaldot.discourse.group/t/topic/202 (Nov 8, 2026)                                                                                       |
| Bridge Zero | Portaldot V3 → EVM testnets via a GRANDPA light client in Solidity (proven mint); way back trusted (2-of-3 committee, one operator on testnet)                                           | github.com/jonathan-moore58/bridge-zero; portaldot.discourse.group/t/topic/136                                                            |

Portaldot itself announced Mainnet V3.0 for Oct 16, 2026 with `beefy` (cross-chain proofs) and `ibridge` modules, and lists
stablecoin integration, wallets and decentralized trading as current focus (Portaldot X account, mirrored at xitter.cf/PortaldotL0).

## What this means for SEAM

1. **Protection sells; dashboards alone do not survive.** Zapper's shutdown and DeFi Saver's numbers (most automated value
   is defensive: liquidation protection and auto-repay) point to protection and bounded automation as the retention
   driver. SEAM's differentiator is the evidence chain: every automated action is a bounded intent with a verified
   receipt, and alerts are never presented as executions.
2. **Approval hygiene is expected.** DeBank users expect approval discovery and revocation; SEAM Shield now discovers
   and revokes Assets-pallet approvals on V3 and blocks unlimited approvals before signing.
3. **Portaldot gaps SEAM can fill now:** a portfolio view across native assets and DEX LP positions, keeper orders on the
   native DEX, and protection tooling. No verified lending, perpetuals or RWA venue exists on Portaldot yet, so those
   modules stay research/simulation.
4. **Candidates to integrate after verification:** PortalSwap's EVM AMM (needs contract source/bytecode review and a
   live adapter contract test) and Bridge Zero (third-party, unaudited, trusted return path; read-only status first).

## Not concluded

No user interviews or surveys were run. Demand claims above rest on public product data only.
