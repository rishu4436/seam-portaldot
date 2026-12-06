# User guide (SEAM 2.0, testnet)

Everything here runs on the **Portaldot V3 testnet** with test tokens (tPOT). Nothing has real value.

## What works today

- **Native swaps** in the console: https://seam-portaldot.vercel.app/console.html?view=defi with a Polkadot wallet.
- **Portfolio (API):** `GET /v1/portfolio/v3/<your SS58 address>` returns native, asset and LP holdings valued in tPOT
  from pool reserves. Prices are pool mid prices, not executable quotes. Assets without a pool show as unpriced.
- **Calculators (API, no sign-in):** credit health and liquidation price, impermanent loss, APR/APY, refinancing, stress
  tests: `POST /v1/calc/<name>`.
- **Intents (API, signed in):** create, list and revoke bounded financial intents.
- **Shield:** before signing, SEAM explains the transaction and blocks unlimited approvals, unknown recipients, wrong
  chains, stale quotes, insufficient balances and unsupported calls.
- **Orders (worker):** limit, stop-loss, take-profit, trailing stop, OCO, recurring and TWAP orders run by a keeper.
  Alerts only notify. No order is guaranteed to fill.

## Signing in

1. `POST /v1/auth/challenge` with your address. 2. Sign the returned message in your wallet. 3. `POST /v1/auth/verify`.
   The session cookie is HttpOnly and expires; sign out with `POST /v1/auth/logout`.

## Things SEAM will never do

Hold your keys, sign for you without an approved bounded intent, show an alert as an executed order, or show an unknown
price as zero. "Verified" means the finalized chain state matched the approved plan.

## Not available yet

Lending, P2P credit, perpetuals, RWA, bridging and a hosted SEAM 2.0 web app.
