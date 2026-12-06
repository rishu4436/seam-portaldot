# Deployments

| Component                       | Where                                                   | Version / commit                                                     | Status                                                                  |
| ------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Console (kernel + native swaps) | https://seam-portaldot.vercel.app/console.html          | see `docs/deployment-2026-11-03.md` and `docs/live-qa-2026-11-06.md` | Live (testnet only)                                                     |
| Control plane                   | Railway (see `services/control-plane/README.md`)        | per that README                                                      | Existing; not changed by SEAM 2.0                                       |
| `services/api` (SEAM 2.0)       | not deployed                                            | Dockerfile in `services/api/`                                        | Needs hosting approval and `SEAM_SESSION_SECRET`, origin and domain     |
| `services/worker` (SEAM 2.0)    | not deployed                                            | library + keeper                                                     | Needs a host with a persistent volume (or Postgres)                     |
| `SeamP2PCredit`                 | V3 testnet `0x635c63e571ed25dd498582cf3a7b6e6214616764` | tx `0xdd367dca…e3f3`, block 782270, runtime keccak `0xd78372fd…c1b4` | TESTNET_VERIFIED (2026-12-07 00:31 IST); test assets 806707/806708 only |

## Networks used

Portaldot V3 testnet only: `https://test-node-v3.portaldot.dev` (genesis `0xd4f9acbc…83bd`, spec 3002, tPOT 14 decimals).
Mainnet is refused by URL and genesis checks in every script.

## Recording a deployment

Add a row with URL, commit hash, image digest or build id, date (IST), who approved it and the smoke-test result.
