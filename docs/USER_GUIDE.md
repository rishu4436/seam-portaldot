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
- **P2P credit (testnet, test assets):** borrow against collateral or lend with fixed terms through the SEAM credit
  contract. `POST /v1/credit/build` returns the exact unsigned steps. There is no price liquidation: if a loan is not
  repaid in full by maturity + grace, the lender can claim all the collateral. `GET /v1/credit/loans/:id/refinance`
  (or ask the agent "refinance loan 3") compares open offers that would extend your loan. Old interest is always paid
  in full, and refinancing takes two separate wallet transactions.
- **Agent memory:** save your preferences (risk tolerance, APR limits, watchlist, a note) with
  `POST /v1/agent/memory`, and delete them any time with `POST /v1/agent/memory/forget`. Only you can write them, and
  they are never sent to an AI model. With a news key configured, "why did X drop?" lists dated headlines without
  claiming a cause.
- **Strategies (API):** create private strategies, backtest them on SEAM-held datasets, publish, fork, report and
  activate a pinned version with your own tighter limits. Backtest, paper and live records are shown separately.

## Web app

`packages/console/app.html` (run `npm run dev -w @seam/console` and open `/app.html?api=<API URL>`). Sign in with a
Polkadot wallet extension. The tabs are Overview (V3 portfolio), Agent (questions, mode selector, unsigned steps
for review), Strategies (ranked marketplace, SEAM-run backtests), Credit (your loans, refinancing comparison) and
Settings (what SEAM remembers; delete any time). The session token lives in memory only, so a reload signs in again. The API must list the app's origin in `SEAM_API_ORIGIN`.

## Signing in

1. `POST /v1/auth/challenge` with your address. 2. Sign the returned message in your wallet. 3. `POST /v1/auth/verify`.
   The session cookie is HttpOnly and expires; sign out with `POST /v1/auth/logout`.

## Things SEAM will never do

Hold your keys, sign for you without an approved bounded intent, show an alert as an executed order, or show an unknown
price as zero. "Verified" means the finalized chain state matched the approved plan.

## Not available yet

Pooled lending, perpetuals, RWA, bridging, an agent chat endpoint and a hosted SEAM 2.0 web app.
