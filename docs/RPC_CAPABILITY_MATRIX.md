# Portaldot V3 RPC capability matrix (live)

Source: `node packages/chain/scripts/kvm/v3-kvm-probes.mjs` against the public V3 testnet on 2026-12-07 (IST),
evidence `evidence/testnet-v3/kvm/kvm-probes-1796613999.json`. Guide: KVM guide chapter 5 (SHA-256 in
`docs/PORTALDOT_KVM_KASM_COMPATIBILITY.md`). Re-run the script after any runtime or `eth-rpc` upgrade: these are
observations of one build (`eth-rpc/main-fddd431`, runtime `portaldot-v3` spec 3002), not guarantees.

Endpoints: Ethereum JSON-RPC `https://test-evm-rpc-v3.portaldot.dev` (HTTP only), Substrate
`wss://test-node-v3.portaldot.dev` / `https://test-node-v3.portaldot.dev`.

## Ethereum JSON-RPC (`eth-rpc`)

| Method                                                                                                                                                             | Live result                                                                                           | SEAM use                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `eth_chainId`                                                                                                                                                      | ok, `0x190f1ca9` = 420420777                                                                          | network identity check before every signature                          |
| `eth_blockNumber`                                                                                                                                                  | ok (same numbering as Substrate blocks)                                                               | polling                                                                |
| `eth_gasPrice`                                                                                                                                                     | ok, 6,985 wei (= base fee)                                                                            | fee field bound into approval                                          |
| `eth_maxPriorityFeePerGas`                                                                                                                                         | ok, `0x0`                                                                                             | EIP-1559 tip is zero; SEAM sends legacy `gasPrice` txs (KVM §4.3)      |
| `eth_feeHistory`                                                                                                                                                   | ok                                                                                                    | informational only                                                     |
| `eth_syncing`, `net_version` (`"420420777"`), `net_listening`, `net_peerCount`, `system_health`                                                                    | ok                                                                                                    | health                                                                 |
| `web3_clientVersion`                                                                                                                                               | ok, `eth-rpc/main-fddd431/x86_64-unknown-linux-gnu/rustc1.98.0`                                       | recorded in evidence                                                   |
| `web3_sha3`                                                                                                                                                        | **not found** (-32601)                                                                                | not used                                                               |
| `eth_accounts`                                                                                                                                                     | ok, `[]`                                                                                              | never used for signing                                                 |
| `eth_getBalance`                                                                                                                                                   | ok; equals `(free − ED) × 10^4 + Revive dust` (see ACCOUNT_MAPPING_AND_DENOMINATIONS.md)              | display only; native reads are authoritative                           |
| `eth_getTransactionCount`, `eth_getCode`, `eth_getStorageAt`                                                                                                       | ok                                                                                                    | nonce, deployment verification                                         |
| `eth_getBlockByNumber` `latest` / `finalized` / `safe` / `pending` / `earliest`                                                                                    | all ok                                                                                                | `finalized` == GRANDPA finalized head (same number and hash, verified) |
| `eth_getBlockTransactionCountByNumber`                                                                                                                             | ok                                                                                                    | –                                                                      |
| `eth_getBlockReceipts`                                                                                                                                             | ok (not listed on the guide's page; listed in its table)                                              | batch receipt reads                                                    |
| `eth_getTransactionByHash`, `eth_getTransactionReceipt`                                                                                                            | ok; unknown hash → `null`                                                                             | receipts (never sufficient alone; finality + postconditions required)  |
| `eth_call`                                                                                                                                                         | ok; revert → code `3` "execution reverted" with revert data                                           | simulations, negative probes                                           |
| `eth_call` with state override (3rd param)                                                                                                                         | ok (code override at a scratch address works)                                                         | precompile probes, pre-deploy simulation                               |
| `eth_estimateGas`                                                                                                                                                  | ok; with state override also accepted                                                                 | balance check `estimate × gasPrice`                                    |
| `eth_getLogs`                                                                                                                                                      | ok, including a 1,000-block range filtered by address                                                 | event polling baseline (§37.6)                                         |
| `eth_sendRawTransaction`                                                                                                                                           | ok; malformed → -32000 "Invalid transaction"; wrong chain id or unfunded → 1010 "Invalid Transaction" | submission                                                             |
| `eth_sendTransaction`                                                                                                                                              | exists, -32000 "Account not found" (node holds no keys)                                               | never used                                                             |
| `debug_traceTransaction`, `debug_traceBlockByNumber`, `debug_traceCall` (callTracer)                                                                               | ok                                                                                                    | diagnostics only                                                       |
| JSON-RPC batch (array body)                                                                                                                                        | ok                                                                                                    | optional                                                               |
| `eth_newFilter`, `eth_newBlockFilter`, `eth_getFilterChanges`, `eth_uninstallFilter`                                                                               | **not found**                                                                                         | not used: SEAM polls `eth_getLogs` with durable cursors                |
| `eth_subscribe`                                                                                                                                                    | -32603 Internal error over HTTP (no WebSocket endpoint; guide removed the WS section)                 | not used                                                               |
| `eth_createAccessList`, `eth_getProof`, `eth_protocolVersion`, `eth_sign`, `eth_signTransaction`, `eth_getUncleCountByBlockNumber`, `txpool_status`, `rpc_modules` | **not found**                                                                                         | not used                                                               |

### Error semantics observed

| Case                                     | Code            | Message                                                          |
| ---------------------------------------- | --------------- | ---------------------------------------------------------------- |
| invalid address                          | -32602          | Invalid params ("invalid length 14, expected … 20 bytes")        |
| missing params                           | -32602          | Invalid params ("No more params")                                |
| unknown selector / reverting estimate    | 3               | execution reverted (data `0x`)                                   |
| block `0xffffffff`                       | –               | `result: null` (not an error)                                    |
| malformed raw tx                         | -32000          | Invalid transaction                                              |
| correctly signed tx for chain id 1       | 1010            | Invalid Transaction (replay across chains rejected)              |
| correctly signed tx from an unfunded key | 1010            | Invalid Transaction                                              |
| unreachable host                         | transport error | surfaced by SEAM as `transportError`; `resilient-rpc` fails over |

The guide (§5.3) says the adapter uses -32600 for its own errors with a TODO to move to EIP-1474; on this build
we observed -32602/-32000/3/1010 instead. SEAM never branches on a single numeric code alone.

## Substrate RPC / runtime APIs used by SEAM

| Capability                                                                         | Live result                                                                                                                                                               |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `system_properties`                                                                | `ss58Format 42, tokenDecimals [14], tokenSymbol ["tPOT"]`                                                                                                                 |
| `state_getRuntimeVersion`                                                          | `portaldot-v3` spec 3002                                                                                                                                                  |
| `chain_getFinalizedHead`                                                           | GRANDPA finalized head, 2 blocks behind best in the probe                                                                                                                 |
| `system_dryRun` (signed)                                                           | ok – used by SEAM's submit gate and the map-account probe                                                                                                                 |
| `ReviveApi`                                                                        | `address`, `account_id`, `balance`, `nonce`, `call`, `instantiate`, `upload_code`, `eth_estimate_gas`, `eth_block_hash`, `trace_*`, `new_balance_with_dust` … all present |
| `ContractsApi` (KASM)                                                              | `call`, `instantiate`, `upload_code`, `get_storage` present                                                                                                               |
| `TransactionPaymentApi_query_info`                                                 | **panics inside the runtime** for signed `revive.*` extrinsics built by polkadot.js (WASM backtrace in the probe log); SEAM uses dry runs + measured fees instead         |
| `OracleApi`, `AssetConversionApi`, `NominationPoolsApi`, `StakingApi`, `AssetsApi` | present (see docs/PORTALDOT_INFRASTRUCTURE_AUDIT.md module research)                                                                                                      |

## Finality

`eth_getBlockByNumber("finalized")` returned block 787,252 with hash `0x8358…6f2b`, identical to the GRANDPA
finalized head and to `ReviveApi.eth_block_hash(787252)`. SEAM's source of finality remains
`chain_getFinalizedHead`; a receipt or an event in a best block is "included", not "finalized".
