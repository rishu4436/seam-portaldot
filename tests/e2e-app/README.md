# Browser end-to-end test: SEAM consumer app

`npm run build && npm run test:e2e:app` (about 5 s) drives `packages/console/app.html` in a real headless Chromium,
using the real SEAM API server (`services/api` `createApi`) with fixture data sources. The app is served by Vite.

- **Sign-in:** a Polkadot-style injected wallet whose `signRaw` is backed by a throwaway sr25519 key (`//SeamE2E`) in
  the test process. The API verifies the real signature (the `<Bytes>`-wrapped form that extensions produce).
- **Covered:**
  - signed-out state;
  - portfolio as a lower bound when a holding is unpriced;
  - agent: deterministic answers, mode gating, refinancing without steps in planning and with 4 unsigned steps in
    explicit-approval;
  - strategies: ranking text, hostile `<img onerror>` text rendered inert, a SEAM-run backtest and a refreshed track
    record;
  - credit: roles and the refinance table with the best option;
  - settings memory: save, refused input, the agent reading it, delete everything;
  - sign-out, mobile width without overflow, and no page errors, console errors or dialogs.
- **Not covered:** no chain, network or funds are used. Live data paths are covered by the package tests and the
  testnet evidence.
- **Browser:** `SEAM_E2E_CHROME`, else Playwright's own Chromium, else a cached `~/.cache/ms-playwright/chromium-*`,
  else `/usr/bin/google-chrome`. `SEAM_E2E_SCREENSHOTS=dir` keeps the screenshots.
