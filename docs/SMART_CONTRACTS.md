# Smart contracts

SEAM 2.0's verified execution paths use **runtime pallets**, not SEAM contracts: AssetConversion (native DEX swaps and
liquidity) and Assets (transfers, approvals). No SEAM 2.0 contract holds user funds.

## Contracts in the repository

| Contract                            | Purpose                                                                | Status                                                                                           |
| ----------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `contracts/defi/SeamDeFi.sol`       | Postcondition router, ERC-4626 asset-holding vault (no yield strategy) | Local + engineering review (`docs/defi-v3-engineering-review.md`); not audited; V3 signing gated |
| `contracts/defi/SeamTestMarket.sol` | Constant-product reference pool for local tests                        | Local fixture only                                                                               |
| `contracts/defi/SeamV3Scenario.sol` | V3 scenario harness                                                    | Simulation evidence (`docs/defi-v3-simulation-2026-11-05.json`)                                  |
| `contracts/escrow/Escrow*.sol`      | Escrow experiments, dry-run on V3                                      | Dry-run only (`docs/defi-v3-read-audit-2026-11-04.json`)                                         |
| `contracts/seam-demo`               | ink! demo contract for the kernel flows                                | Testnet-run 2026-10-19 (see `evidence/testnet-v3/README.md`)                                     |

## Not built (by decision)

- **P2P credit / lending contracts:** no verified settlement asset with real value, oracle or recovery path on Portaldot
  V3. Credit math exists in `@seam/finance`; execution stays disabled (see `docs/DECISIONS.md`).
- **Perpetuals / RWA:** no verified venue or issuer on Portaldot.
- **SEAM-specific yield vault:** a vault without a real strategy would advertise artificial yield; the existing vault says so.

## Rules for any future contract

Deterministic build with recorded compiler version and bytecode hash; unit tests including rounding, donation and
first-depositor attacks; role and upgrade review; deployment address and tx hash in `docs/DEPLOYMENTS.md`; testnet
evidence before any `TESTNET_VERIFIED` claim; independent audit before mainnet.
