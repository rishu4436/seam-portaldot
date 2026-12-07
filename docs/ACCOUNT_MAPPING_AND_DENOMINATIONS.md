# Account mapping and denominations on Portaldot V3

Everything below was measured on the public V3 testnet (genesis `0xd4f9acbc…83bd`, runtime `portaldot-v3` spec 3002)
on 2026-12-07 IST. Evidence: `evidence/testnet-v3/kvm/kvm-probes-1796613999.json` and
`evidence/testnet-v3/kvm/mapaccount-dryrun-1796614105.json`. Code: `packages/chain/src/kvm/denomination.ts`,
`packages/chain/src/kvm/account-mapping.ts` (unit tests `packages/chain/tests/kvm-denomination-mapping.test.ts`).

## Denominations

| Fact                                 | Source                                     | Value                                                        |
| ------------------------------------ | ------------------------------------------ | ------------------------------------------------------------ |
| Native decimals                      | `system_properties.tokenDecimals`          | **14**                                                       |
| Native symbol                        | `system_properties.tokenSymbol`            | `tPOT` (the guide's `tPOTv3` is a wallet display label only) |
| EVM-facing decimals                  | KVM guide §2.1, `eth_getBalance`           | 18                                                           |
| Conversion ratio                     | runtime constant `Revive.NativeToEthRatio` | **10,000 wei per planck** (consistent with 10^(18−14))       |
| Existential deposit                  | `Balances.ExistentialDeposit`              | 10,000,000,000,000 planck = 0.1 tPOT                         |
| `System.minimumBalance()` precompile | eth_call to `0x…0900`                      | 100,000,000,000,000,000 = the ED **in wei** (0.1 × 10^18)    |

Rules SEAM enforces (`denominationFrom`, `evmToNative`, `parseNative`, `parseEvm`):

- Build the denomination from **live** `tokenDecimals` and `NativeToEthRatio`; refuse to proceed if
  `ratio ≠ 10^(18 − tokenDecimals)`. The 14-decimal value is a fixture for tests, never a hard-coded constant.
- bigint only. `nativeToEvm(planck) = planck × ratio` is always exact.
- `evmToNative(wei)` throws `NONREPRESENTABLE` unless `wei % ratio == 0`. A user amount with more precision than
  one planck throws `TOO_PRECISE`; nothing is ever rounded silently before signing.
- Token decimals (e.g. DUCAT 10, SEAM test assets 0) come from `Assets.metadata` storage and are independent of the
  native decimals.

### What the runtime does with sub-planck values (observed)

- `eth_estimateGas` for a transfer of **1 wei** and of **10,001 wei** both succeed: the runtime accepts
  nonrepresentable values. pallet-revive keeps the sub-planck remainder as per-account **dust**
  (`Revive.AccountInfoOf(h160).dust`); `ReviveApi.new_balance_with_dust(10001)` returned `(10000000000001, 1)`.
- The SEAM EVM test key has 4,160 wei of dust from EVM fee charging. SEAM still rejects nonrepresentable amounts at
  the policy layer, because native readers (Substrate) cannot see dust and balances would not reconcile.

### What `eth_getBalance` reports

Measured on three account types in the same block:

`eth_getBalance(h160) = (free − ED) × 10^4 + dust`

| Account                         | free (planck)             | reserved                                 | dust (wei) | eth_getBalance (wei)        |
| ------------------------------- | ------------------------- | ---------------------------------------- | ---------- | --------------------------- |
| SEAM wallet (sr25519, mapped)   | 80,777,581,480,812,819    | 340,000,000,000,000                      | 0          | 807,675,814,808,128,190,000 |
| SEAM EVM key (fallback account) | 593,338,201,500,395       | 0                                        | 4,160      | 5,833,382,015,003,954,160   |
| SeamP2PCredit contract          | 10,000,000,000,000 (= ED) | 6,427,650,000,000,000 (storage deposits) | 0          | 0                           |

So the EVM view hides the existential deposit and all reserved/held funds (storage deposits). SEAM's portfolio uses
native `System.Account` reads as the authoritative balance and shows the EVM view only as "spendable from KVM".

## Account identity

| Direction                            | Rule (KVM guide §2.3)                               | Live result                                                                                                                                          |
| ------------------------------------ | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ethereum H160 → AccountId32          | `h160 ++ 0xEE × 12` (fallback; reversible)          | EVM key and a fresh secp256k1 key: `System.toAccountId` and `ReviveApi.account_id` both return the fallback                                          |
| AccountId32 ending in 0xEE×12 → H160 | first 20 bytes                                      | –                                                                                                                                                    |
| sr25519/ed25519 AccountId32 → H160   | last 20 bytes of `keccak256(pubkey)` (irreversible) | SEAM wallet `0x81ed1dfb…01ec`, and a fresh sr25519 key: `ReviveApi.address` equals SEAM's keccak derivation                                          |
| H160 → AccountId32 (reverse lookup)  | `Revive.OriginalAccount` first, else fallback       | SEAM wallet: `OriginalAccount(0x81ed…01ec) = 5Exjao…` (mapped). Fresh sr25519 key: **no entry → resolves to the 0xEE fallback, a different account** |
| Contract accounts                    | fallback account of the contract address            | SeamP2PCredit `0x635c…6764` → `0x635c…6764ee…ee`; its asset balances live there                                                                      |

`resolveH160(h160, originalAccount)` reproduces the runtime and refuses an `OriginalAccount` value that does not
hash back to the same H160. `sameBalance(nativeId, resolution)` is false for an unmapped native account: funds sent
to its keccak H160 from MetaMask land on a fallback account the native key does not control through normal
Substrate transfers (it can only reach them via `revive.dispatch_as_fallback_account`).

### Mapping on this runtime

| Item                                                           | Live result                                                                                                  |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `Revive.AutoMap` constant                                      | **true** – accounts are mapped automatically when they first use Revive                                      |
| `revive.map_account` (signed dry run, already-mapped wallet)   | `Ok` – succeeds as a no-op here, contrary to the guide's FAQ ("fails if already mapped"); not submitted      |
| `revive.unmap_account` (signed dry run)                        | `Revive.AutoMappingEnabled` – "Manual mapping is disabled when auto-mapping is enabled"                      |
| `revive.dispatch_as_fallback_account(remark)` (signed dry run) | `Ok`                                                                                                         |
| `batch_map_accounts`                                           | present in metadata, not probed                                                                              |
| Required deposit                                               | not observed (no deposit-bearing map was submitted; the only mapping in our evidence happened automatically) |

SEAM never maps, unmaps or moves funds between representations automatically. Identity linking in
`packages/identity` still requires both keys to sign the same link statement; the on-chain mapping is checked
with `resolveH160` before any balance is shown as shared.

## Discrepancies between the guide and the network

1. `ownCodeHash()` is documented as BLAKE2-256; from a contract it returned **keccak256 of the runtime code**
   (`0x37b8…efb8` for the NativeProbe runtime). From an EOA it returns `keccak256("")`.
2. `map_account` on an already-mapped account dry-runs `Ok` (guide FAQ says it fails).
3. The ERC-20 precompile answers `name()`, `symbol()`, `decimals()` when `Assets.metadata` exists (DUCAT →
   "Ducat", "DUCAT", 10) and reverts `Metadata not found` otherwise; the guide says not to call them. SEAM keeps
   reading metadata from storage.
4. `eth_getBalance` excludes the existential deposit (not stated in the guide).
5. RPC error codes differ from the guide's -32600 description (see RPC_CAPABILITY_MATRIX.md).
