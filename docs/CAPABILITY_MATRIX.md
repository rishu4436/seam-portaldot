# Capability matrix

States: UNKNOWN, RESEARCHING, DOCUMENTED, READ_ONLY_VERIFIED, TESTNET_VERIFIED, MAINNET_READ_VERIFIED,
MAINNET_EXECUTION_VERIFIED, DISABLED, BLOCKED. A state above DOCUMENTED needs evidence on that network
(`packages/protocol-adapters/src/registry.ts` refuses promotion otherwise). Mainnet execution is off by default and
needs MAINNET_EXECUTION_VERIFIED plus owner authorization. Updated 2026-12-07 (final wrap-up).

## Portaldot V3 testnet (`polkadot:d4f9acbcf7f52388d8b095abe3c198d1`, spec 3002; 3003 since 2026-12)

| Integration                                     | Capability                                                                   | State                                                                                                         | Evidence                                                                                |
| ----------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Native DEX (AssetConversion pallet 65)          | discover assets / pools / quotes / balances                                  | READ_ONLY_VERIFIED                                                                                            | `packages/protocol-adapters/test/native-dex.live.test.ts` (`npm run test:live-v3`)      |
|                                                 | build + sign + submit swap                                                   | TESTNET_VERIFIED                                                                                              | `0x50418d2f…9a60` #781118, `0x9a61c6f1…fb85` #781137; earlier `0x0e366e26…078b` #341514 |
|                                                 | outcome verification (SwapExecuted + balances)                               | TESTNET_VERIFIED                                                                                              | same                                                                                    |
|                                                 | positions                                                                    | UNKNOWN (not applicable)                                                                                      |                                                                                         |
| Assets pallet (create/mint/transfer)            | execution                                                                    | TESTNET_VERIFIED                                                                                              | `evidence/testnet-v3` (2026-10-19)                                                      |
| Nfts pallet                                     | execution                                                                    | TESTNET_VERIFIED                                                                                              | `evidence/testnet-v3`                                                                   |
| Utility.batch_all atomic + rollback             | execution                                                                    | TESTNET_VERIFIED                                                                                              | `evidence/testnet-v3`                                                                   |
| Revive EVM deploy / call                        | execution                                                                    | TESTNET_VERIFIED (effect verified only with an emitted event)                                                 | `evidence/testnet-v3`                                                                   |
| SEAM test market + vault (`contracts/defi`)     | execution                                                                    | TESTNET_VERIFIED for setup; no yield strategy, not audited                                                    | `docs/defi-v3-setup-release-2026-11-05.md`                                              |
| SEAM P2P credit (`0x635c63e5…6764`)             | open / take / repay / claim / cancel                                         | TESTNET_VERIFIED (test assets 806707/806708; not audited)                                                     | `docs/TESTNET_EVIDENCE.md` (credit), 3 reconciled lifecycles                            |
| Assets ERC-20 precompile (Revive)               | balanceOf / approve / allowance / transfer / transferFrom (EOA and contract) | TESTNET_VERIFIED (`kvm/erc20-surface-1796615001.json`)                                                        |
| EVM RPC `test-evm-rpc-v3.portaldot.dev`         | chain id 420420777                                                           | READ_ONLY_VERIFIED                                                                                            | `eth_chainId` = `0x190f1ca9` (2026-12-06)                                               |
| SEAM paper price feed (worker)                  | read pool mid-price, aggregate to bars                                       | READ_ONLY_VERIFIED                                                                                            | `evidence/testnet-v3/seam2/paper-feed-1796587547.json` (6 bars, no tx)                  |
| SEAM credit refinancing comparison              | compare offers; live refinance (L4 → L5)                                     | TESTNET_VERIFIED (13 txs, `evidence/testnet-v3/seam2/credit-refinance-1796614793.json`)                       |
| PortalSwap / iSwap contracts                    | any                                                                          | RESEARCHING                                                                                                   | no verified addresses/ABIs                                                              |
| Bridge Zero / iBridge                           | any                                                                          | BLOCKED                                                                                                       | previously reported as internal testing; no public verified interface                   |
| DaaS (Default-as-a-Service)                     | any                                                                          | BLOCKED                                                                                                       | no public docs, addresses or ABIs found                                                 |
| Oracles / price feeds                           | any                                                                          | BLOCKED (Oracle pallet present, 0 values; `kvm/module-infra-1796615071.json`)                                 |
| Stablecoins (pUSDT, rUSD test pools)            | any                                                                          | DOCUMENTED (test assets only, not redeemable)                                                                 | pools visible on native DEX                                                             |
| Native staking                                  | nomination pool join / unbond                                                | TESTNET_VERIFIED (`earn/nomination-pool-1797154678.json`, in-app path `earn/earn-app-path-1797160347.json`); in-app Earn view live; unbonding ≈168 days; no APY shown (none on chain)            |
| KASM (pallet-contracts, ink! 5.1.1)             | upload / instantiate / call / events / rollback / terminate                  | TESTNET_VERIFIED (`kasm/kasm-lifecycle-1797154357.json`, `kasm/kasm-probe-1796616848.json`)                   |
| Contract deposits (spec 3003)                   | Revive / Contracts storage deposit measurement                               | TESTNET_VERIFIED (`seam2/deposit-measure-1797154148.json`: 8.9919 tPOT for a Counter-sized contract, was ≈52) |
| KVM System / Storage precompiles, eth RPC suite | probes                                                                       | TESTNET_VERIFIED (`kvm/kvm-probes-1796613999.json`; see `docs/PORTALDOT_KVM_KASM_COMPATIBILITY.md`)           |

## Portaldot mainnet

| Integration                           | Capability | State                                               | Evidence                                                 |
| ------------------------------------- | ---------- | --------------------------------------------------- | -------------------------------------------------------- |
| Runtime metadata snapshot (spec 1002) | read       | MAINNET_READ_VERIFIED (snapshot at block 2,721,455) | `packages/chain/fixtures`                                |
| Anything executable                   | execution  | DISABLED                                            | never submitted; requires owner authorization and audits |

## Off-chain data providers

| Provider                 | Capability                           | State                                     | Blocker                                  |
| ------------------------ | ------------------------------------ | ----------------------------------------- | ---------------------------------------- |
| CoinGecko (Demo/Pro API) | prices, OHLC                         | IMPLEMENTED, unit-tested with mocked HTTP | `COINGECKO_API_KEY` (+ `COINGECKO_PLAN`) |
| CoinMarketCap Pro API    | quotes, historical OHLCV (paid plan) | IMPLEMENTED, unit-tested with mocked HTTP | `COINMARKETCAP_API_KEY`                  |
| Telegram Bot API         | notifications                        | IMPLEMENTED, unit-tested                  | `SEAM_TELEGRAM_BOT_TOKEN`                |
| LLM providers            | agent routing only                   | IMPLEMENTED, recorded request shapes only | optional user/owner keys                 |
| CryptoPanic news (v2)    | agent `asset_move` headlines         | IMPLEMENTED, recorded responses only      | `SEAM_NEWS_API_KEY`                      |
