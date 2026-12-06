# Business model

Status: proposal. No fees are enabled. Fees require owner authorization (`ownerAuthorizationRef`) and are hard-capped at
100 bps in `@seam/finance` (`fees.ts`).

## Revenue options

| Option                        | How                                                              | Notes                                                                     |
| ----------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Execution fee on swaps/orders | Small bps fee shown in the plan before approval                  | Must be disclosed in Shield's effects; never hidden in the minimum output |
| Automation subscription       | Monthly plan for keeper orders, protection rules, alert channels | Comparable products charge per action (DeFi Saver: +0.05% vs manual)      |
| Pro intelligence              | Paid market data tiers (CoinGecko/CMC costs passed through)      | Needs API keys and plan choice                                            |
| B2B API                       | Intent/receipt verification and Shield analysis as an API        | Uses the existing control-plane pattern                                   |
| Ecosystem grants              | Portaldot ecosystem support for infrastructure                   | Not revenue; bootstraps hosting                                           |

## Costs

Hosting (API, worker, Postgres), RPC capacity, market-data plans, notification channels, audits.

## Principles

Fees visible before signing; no fee on failed or blocked actions; no paid placement in quotes or yield rankings.
