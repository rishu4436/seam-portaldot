# Smart contracts

SEAM 2.0's swap, liquidity and approval paths use **runtime pallets**: AssetConversion (native DEX swaps and
liquidity) and Assets (transfers, approvals). The one SEAM 2.0 contract that holds funds is `SeamP2PCredit`
(testnet only, test assets only, not audited).

## Contracts in the repository

| Contract                                                | Purpose                                                                          | Status                                                                                           |
| ------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `contracts/defi/SeamDeFi.sol`                           | Postcondition router, ERC-4626 asset-holding vault (no yield strategy)           | Local + engineering review (`docs/defi-v3-engineering-review.md`); not audited; V3 signing gated |
| `contracts/defi/SeamTestMarket.sol`                     | Constant-product reference pool for local tests                                  | Local fixture only                                                                               |
| `contracts/defi/SeamV3Scenario.sol`                     | V3 scenario harness                                                              | Simulation evidence (`docs/defi-v3-simulation-2026-11-05.json`)                                  |
| `contracts/escrow/Escrow*.sol`                          | Escrow experiments, dry-run on V3                                                | Dry-run only (`docs/defi-v3-read-audit-2026-11-04.json`)                                         |
| `contracts/credit/SeamP2PCredit.yul`                    | P2P fixed-term credit: request/offer, take, partial repay, default claim, cancel | **TESTNET_VERIFIED** on V3 at `0x635c63e571ed25dd498582cf3a7b6e6214616764`; not audited          |
| `contracts/credit/reference/SeamP2PCreditReference.sol` | Readable Solidity with the same ABI and storage layout                           | Local: every behavioural test runs against both                                                  |
| `contracts/seam-demo`                                   | ink! demo contract for the kernel flows                                          | Testnet-run 2026-10-19 (see `evidence/testnet-v3/README.md`)                                     |

## Not built (by decision)

- **Pooled lending / liquidations:** no verified oracle on Portaldot V3. `SeamP2PCredit` (below) is deliberately
  oracle-free: collateral is claimed only after maturity + grace, never liquidated on price.
- **Perpetuals / RWA:** no verified venue or issuer on Portaldot.
- **SEAM-specific yield vault:** a vault without a real strategy would advertise artificial yield; the existing vault says so.

## SeamP2PCredit

- **Model.** A borrower opens a _request_ (posts collateral, asks for principal) or a lender opens an _offer_ (posts
  principal). The other side `take`s it, and the principal or collateral moves at that moment. The borrower `repay`s
  in parts (an overpayment is capped at the amount due); full repayment releases the collateral. After maturity +
  grace, the lender `claim`s the collateral (default). The opener can `cancel` before anyone takes it.
- **Safety.** There is no admin, pause, upgrade, oracle or price-based liquidation. It rejects callvalue and any
  chain other than 31337 and 420420777. A reentrancy lock covers every token call, and a token must return 32-byte
  true. Tokens are restricted to Assets-pallet precompile addresses. Amounts are < 2^96 and interest is < 2^127, so
  the packed `repaid` field cannot overflow.
- **Why Yul.** The Solidity build (4.2 KB) would have cost ≈340 tPOT in Revive storage deposit; the Yul build is
  1,582 B runtime (136.68 tPOT). The reference Solidity is the readable specification, and the test suite runs on both.
- **Storage costs on V3.** `open` reserves ≈23 tPOT (5 new 32-byte slots, plus a 1 tPOT asset account the first
  time); closing zeroes 3 slots and refunds about 12 tPOT. This cost is shown to the user before signing.
- **Build.** solc 0.8.38 (cancun), Yul optimizer runs 1. Runtime keccak
  `0xd78372fdb401c638e4ce39d9e22384067825ce76d6fdd2a66c594b76e0b6c1b4`. Reproduce it with
  `node packages/credit/scripts/build-contracts.mjs`; `packages/credit/test/deployments.test.ts` pins the hash.

## Rules for any future contract

Deterministic build with recorded compiler version and bytecode hash; unit tests including rounding, donation and
first-depositor attacks; role and upgrade review; deployment address and tx hash in `docs/DEPLOYMENTS.md`; testnet
evidence before any `TESTNET_VERIFIED` claim; independent audit before mainnet.
