# SEAM chain stream: testnet evidence report v1 (2026-12-07 IST)

Network: Portaldot V3 testnet (spec 3002, genesis `0xd4f9acbc…83bd`, KVM chain ID 420420777). No mainnet execution.
Signers: SEAM test wallet `5ExjaoAwuDG42GbnX6GQBdhNugSv59nXj2HKiUXoS7qkhFV1` (H160 `0x81ed1dfbec067703fdca3daa7efcbeff4ba101ec`)
and EVM test key `0x3fF56307212D525628832B35DE2150aC04A0DeCf`. All transactions below are finalized.
The full doc-to-test matrix is in `docs/PORTALDOT_KVM_KASM_COMPATIBILITY.md`.

## Budget (measured against the 08:58 IST baseline, wallet free+reserved plus the EVM key)

Baseline: 811.17581480812819 + 5.93338201500395 = 817.10919682313214 tPOT. After the KASM probe:
796.68781998542047 + 4.21637012933454 = 800.90419011475501 tPOT. That is **16.205 tPOT spent**. The later Earn
step moved 1 tPOT into a nomination-pool hold (returned after era 892) and cost about 0.027 tPOT in fees.

| Step | Net tPOT |
| --- | --- |
| Refinancing (13 txs) | 15.668 |
| ERC-20 write surface (4 txs) | 0.083 |
| KASM upload/remove cycle (2 txs) | 0.182 |
| KASM instance lifecycle (8 txs; 63.98 tPOT held, all of it returned) | ≈0.17 |
| Earn join + unbond (2 txs) | ≈0.027 fees (+1.0 held until era 892) |

## Transactions

Refinancing (`seam2/credit-refinance-1796614793.json`):
`0x4eaba1ae…dd30` #787332, `0x71b1ae4e…a653` #787339, `0x5fea1399…fcdf` #787343, `0x28a6fe08…0aa2` #787347,
`0x32086ec4…f023` #787351, `0xf718a6b6…9865` #787355, `0x91b11f98…cb99` #787363, `0x8d5f07a9…7f59` #787371,
`0xcbed2a49…ee67` #787378, `0x281265d5…c27a` #787385, `0xe85aebe9…441e` #787392, `0xd8ff90b6…5e9a` #787399,
`0x34df72e7…4f25` #787407.

ERC-20 precompile, asset 806707 (`kvm/erc20-surface-1796615001.json`): approve `0x3ddbcdeb…8e38` #787433,
transferFrom `0xd3aa8b1c…fb57` #787436, type-2 transfer `0x82f42ccd…79f6` #787440, approve(0) `0x20f277f7…40dc` #787443.

KASM: upload_code `0x24a66072…0a0d` #787545, remove_code `0x5fb9ddb1…6374` #787548
(`kasm/kasm-upload-cycle-1796615630.json`). Probe lifecycle (`kasm/kasm-probe-1796616848.json`):
instantiate `0xc6a866bd…1e56` #787720, flip `0x8352e4c3…f249` #787732, revert `0xb4effacd…258a` #787735,
trap `0x6be6dde8…81f3` #787738, unknown `0xbe412601…f95f` #787741, OutOfGas `0xcdb484d1…b81a` #787744,
terminate `0xa34de8a3…5411` #787747, remove_code `0x3f65f4cf…cfa2` #787750.

Earn (`earn/nomination-pool-1796616982.json`): join `0x8e7db17d…3909` #787768, unbond `0x4420fd6d…6c79` #787772.

Full hashes are in the JSON files.

## Read-only evidence

`kvm/kvm-probes-1796613999.json` (52 verified, 13 observed, 1 discrepancy), `kvm/mapaccount-dryrun-1796614105.json`,
`kvm/indexer-live-1796616186.json`, `kvm/module-infra-1796615071.json`, `kasm/kasm-dryrun-1796615521.json`.

## Not run, and what it would take

- **ink!-compiled KASM instance (seam_flipper)**: needs a peak hold of 258.442 tPOT plus about 2 tPOT in fees on
  `5ExjaoAwuDG42GbnX6GQBdhNugSv59nXj2HKiUXoS7qkhFV1`. The wallet holds about 793 tPOT, so no new tPOT is needed, only
  budget authorization. Every deposit is refundable through terminate + remove_code, so expected net spend is ≈1–2 tPOT.
  Command: `kasm-live.mjs --phase lifecycle --cap 3`.
- **Live KVM Counter deploy**: 52.05 tPOT deposit (not refundable; the Counter has no terminate). It fits the budget
  but is redundant: SeamP2PCredit already proves KVM deploys.
