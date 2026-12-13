# Mainnet readiness

**Current classification: development in progress.** [Hosted testnet checks](../evidence/hosted/2026-12-13-hosted-e2e-postgres.json)
cover selected flows. An independent audit is still required. Mainnet execution is disabled by default and requires explicit owner authorization per module.

| Module                          | Read-only mainnet     | Mainnet execution | Missing gates                                                                                |
| ------------------------------- | --------------------- | ----------------- | -------------------------------------------------------------------------------------------- |
| Portfolio (V3 native + LP)      | Possible after review | n/a               | Mainnet runtime/layout review, price source beyond pool mid prices, hosting                  |
| Native DEX swaps / liquidity    | n/a                   | Blocked           | Mainnet pallet review (spec, layout), real liquidity, independent audit, owner authorization |
| Advanced orders (keeper)        | n/a                   | Blocked           | Persistent multi-host worker, monitoring, keeper key policy (session keys), audit            |
| Shield analysis                 | Ready as a library    | n/a               | Coverage of more call types; review of decoding against mainnet metadata                     |
| Market data                     | Ready with API keys   | n/a               | CoinGecko / CoinMarketCap keys and plan                                                      |
| Lending, P2P credit, perps, RWA | n/a                   | Not built         | Verified venues, oracles, settlement and recovery                                            |
| Bridge                          | Status read possible  | Not built         | Verified bridge with acceptable trust model                                                  |

## Global gates (all must pass per module)

1. Verified network config and contract/pallet registry for mainnet.
2. Correct accounting proven by tests and reconciliation on testnet.
3. Independent security audit of the execution path; findings resolved.
4. Adequate genuine liquidity and reliable oracle data where prices matter.
5. Tested withdrawal/redemption paths.
6. Monitoring, alerting and the kill switch operated by a named owner.
7. Written owner authorization naming the module, limits and date.
