# Browser end-to-end test: SEAM consumer app

`npm run build && npm run test:e2e:app` drives `packages/console/app.html` in a real headless Chromium, using the real
SEAM API server (`services/api` `createApi`) with fixture data sources. The app is served by Vite.

- **Sign-in:** a Polkadot-style injected wallet whose `signRaw` is backed by a throwaway sr25519 key (`//SeamE2E`) in
  the test process. The user picks the account in the wallet dialog; the API verifies the real signature (the
  `<Bytes>`-wrapped form that extensions produce).
- **Hermetic chain:** requests to `*.portaldot.dev` are answered by the test: `chain_getHeader` gets a fixture header
  (network pill), every other method a JSON-RPC error, so chain-backed views (Markets, Liquidity pools) must show their
  fail-closed error state with no numbers.
- **Covered (18 steps):**
  - signed-out state; wallet dialog sign-in;
  - overview: net worth, allocation, lower-bound alert, module statuses, network pill;
  - portfolio as a lower bound when a holding is unpriced; stress-test precondition;
  - agent chat: deterministic answers, mode gating, refinancing without steps in planning and with 4 unsigned steps in
    explicit-approval;
  - strategies: ranking text, hostile `<img onerror>` text rendered inert, a SEAM-run backtest and a refreshed track
    record;
  - credit: roles, the refinance table with the best option, and a request built by the API as 2 exact unsigned calls
    (bad input refused, nothing signed);
  - settings memory: save, refused input, the agent reading it, delete everything;
  - markets/liquidity fail closed without chain data; impermanent-loss and yield calculators;
  - blocked modules (Earn, Pooled lending, RWA, Bridge, Perpetuals) render "Not available yet" with reasons;
  - command palette (Ctrl+K), theme toggle, Escape closes dialogs;
  - accessibility audit of every module in dark and light themes, signed in: accessible names, one h1, one main,
    labelled nav, unique ids, WCAG AA text contrast;
  - sign-out; mobile width (390 px) on every module with no horizontal overflow, drawer navigation;
  - no page errors, console errors or dialogs.
- **Not covered:** no funds are used. Live chain reads are covered by the package tests, the testnet evidence and
  `tests/e2e-app/live.e2e.mjs` (hosted site).
- **Browser:** `SEAM_E2E_CHROME`, else Playwright's own Chromium, else a cached `~/.cache/ms-playwright/chromium-*`,
  else `/usr/bin/google-chrome`. `SEAM_E2E_SCREENSHOTS=dir` keeps the screenshots.
