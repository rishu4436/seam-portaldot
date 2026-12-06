# Portaldot infrastructure audit

Live checks run 2026-12-06 22:24–22:40 IST from the build machine. Values marked _documented_ come from the master
prompt or earlier repo docs and were not re-verified today.

| Parameter                  | Value                                                                                           | How verified                                 |
| -------------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------- |
| Substrate RPC              | `https://test-node-v3.portaldot.dev` (also `wss://`)                                            | JSON-RPC responses                           |
| Genesis hash               | `0xd4f9acbcf7f52388d8b095abe3c198d19fc510e0343e643e87cfbccb155283bd`                            | `chain_getBlockHash [0]`                     |
| Runtime                    | `portaldot-v3`, spec 3002, transaction version 2                                                | `state_getRuntimeVersion`, SEAM layout check |
| Native token               | tPOT, 14 decimals, SS58 prefix 42                                                               | `system_properties`                          |
| Normalized metadata layout | `0x221ba8f7…b304` (unchanged since the Nov review)                                              | `readNativeSwapContext` layout pin           |
| Finalized height           | ~781,000                                                                                        | finalized head during the runs               |
| EVM RPC                    | `https://test-evm-rpc-v3.portaldot.dev`, chain id 420420777                                     | `eth_chainId` = `0x190f1ca9`                 |
| Native DEX                 | AssetConversion pallet index 65, `swap_exact_tokens_for_tokens` index 3, pool fee 3000 ppm      | metadata + `discoverNativePools`             |
| Native DEX pools           | test assets incl. DUCAT (8801000), STRS (4242), SHARD (5555), rUSD (7770)                       | `discoverNativePools`                        |
| Signed extensions          | include `AuthorizeCall`, `EthSetOrigin` (unknown to polkadot.js registry, treated as no-effect) | registry warning                             |
| Finality                   | GRANDPA; swaps finalized within ~1 minute                                                       | engine swap runs                             |
| Mainnet RPC                | `wss://mainnet.portaldot.io` _documented_; spec 1002 snapshot only                              | not contacted today                          |

## Protocol discovery status

- **PortalSwap / iSwap:** no verified contract addresses or ABIs located; native DEX pallet is the only verified swap venue.
- **Bridge Zero / iBridge:** reported as internal testing; no public verified interface. Bridge execution stays BLOCKED.
- **DaaS:** no public interface documentation, addresses or ABIs. Interfaces would be built behind disabled flags only.
- **Stablecoins:** pools such as rUSD/pUSDT exist on testnet; these are test assets and must not be treated as redeemable.
- **Oracles, flash liquidity, lending, RWA:** none verified on V3.

Execution is never enabled because an address appears in documentation; see `docs/CAPABILITY_MATRIX.md`.
