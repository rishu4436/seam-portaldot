# Browser end-to-end test: SEAM consumer app

`npm run build && npm run test:e2e:app` drives `packages/console/app.html` in a real headless Chromium, using the real
SEAM API server (`services/api` `createApi`) with fixture data sources. The app is served by Vite.

After a build, run `node tests/e2e-app/app.e2e.mjs --built` to exercise the production assets. This also
checks the JavaScript requested on a fresh, signed-out Overview before any interaction. It counts each local
script URL once, gzips each response separately and fails at 130,000 bytes. This measures load size.
Network latency and time to interactive need separate measurement.

- **Sign-in:** a Polkadot-style injected wallet whose `signRaw` is backed by a throwaway sr25519 key (`//SeamE2E`) in
  the test process. The user picks the account in the wallet dialog; the API verifies the real signature (the
  `<Bytes>`-wrapped form that extensions produce).
- **Hermetic chain:** requests to `*.portaldot.dev` are answered by the test: `chain_getHeader` gets a fixture header
  (network pill), every other method a JSON-RPC error, so chain-backed views (Markets, Liquidity pools) must show their
  fail-closed error state with no numbers.
- **Covered**
  - signed-out state; wallet dialog sign-in;
  - overview: net worth, allocation, lower-bound alert, module statuses, network pill;
  - portfolio as a lower bound when a holding is unpriced, stress-test precondition and shared reads across views;
  - agent chat: deterministic answers, mode gating, refinancing without steps in planning and with 4 unsigned steps in
    explicit-approval;
  - strategies: ranking text, hostile `<img onerror>` text rendered inert, a SEAM-run backtest and a refreshed track
    record; paper trading (start, the honest waiting state, worker-fed bars, a paper result, stop);
  - credit: roles, the refinance table with the best option, and a request built by the API as 2 exact unsigned calls
    (bad input refused, nothing signed);
  - settings memory: save, refused input, the agent reading it, delete everything;
  - markets/liquidity fail closed without chain data; impermanent-loss and yield calculators;
  - Shield: the allowance scan fails closed without chain data (no "No allowances" claim); the call check needs input and
    shows no review when the chain cannot be read;
  - Activity: a due-soon alert from the account's real loans (not from loans it only lends), the allowance read failure
    shown instead of "nothing needs your attention", an empty swap journal, and the alert's link into Credit;
  - blocked modules (Pooled lending, RWA, Bridge, Perpetuals) render "Not available yet" with reasons;
  - Earn against a mocked V3 chain (`earn-chain.mjs`: real metadata, SCALE storage, state that signed calls change): pools
    with commission, the unbonding warning, a below-minimum join refused before the wallet, a wallet-signed join, a failed
    signed dry run that is not submitted, a partial unbond with its unlock era, and a withdraw once the era passes;
  - command palette (Ctrl+K), theme toggle, Escape closes dialogs, browser history and feedback draft privacy;
  - accessibility audit of every module in dark and light themes, signed in: accessible names, one h1, one main,
    labelled nav, unique ids, WCAG AA text contrast;
  - sign-out, mobile width (390 px), drawer navigation, cached market prices and transfer of the selected asset into Swap;
  - no page errors, console errors or dialogs.
- **Not covered:** no funds are used. Live chain reads are covered by the package tests, the testnet evidence and
  `tests/e2e-app/live.e2e.mjs` (hosted site).
- **Browser:** `SEAM_E2E_CHROME`, else Playwright's own Chromium, else a cached `~/.cache/ms-playwright/chromium-*`,
  else `/usr/bin/google-chrome`. `SEAM_E2E_SCREENSHOTS=dir` keeps the screenshots.

## Hosted-site check (`live.e2e.mjs`)

`SEAM_LIVE_URL=https://seam-portaldot.vercel.app node tests/e2e-app/live.e2e.mjs` (read-only, signed out, real chain and API):
network pill block height, real native DEX pools in Markets, the embedded swap workspace, every module page with one h1,
the credit deployment record from the API (CORS), Shield decoding two real native swap calls with the live runtime and
the public test address's real balances (a zero-minimum swap must be blocked, a normal one allowed), mobile overflow,
and no page errors. `SEAM_LIVE_API=0` skips API checks (e.g. a local preview). The public V3 node sometimes answers
heavy reads with a CORS-less error page; the browser logs those as CORS errors, the app retries them and marks data
incomplete, and the check counts them separately as node refusals.
