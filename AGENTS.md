# Working on SEAM (for humans and coding agents)

Read `docs/BUILD_STATE.md` first, then `docs/SEAM_2_AUDIT.md`, `docs/CAPABILITY_MATRIX.md` and `docs/DECISIONS.md`.

## Rules

- The repository is public. Never commit keys, keystores, passwords, seeds, API keys or `.env` files. `.gitignore`
  blocks `*wallet*.json`, `*keystore*.json` and `secrets/`; do not name evidence files with those words.
- Testnet only. Mainnet signing needs an independent audit and explicit owner authorization (`docs/MAINNET_READINESS.md`).
- Do not change the execution kernel (`packages/compiler`, `policy`, `chain`, `sdk`) without tests and a review note;
  new features wrap it through `@seam/protocol-adapters`.
- Money is `bigint` in base units. Use `@seam/finance` decimals (half-even rounding). Never use floats for settlement.
- Assets are identified by chain-qualified ids (`<caip2>/<namespace>:<ref>`), never by ticker.
- A capability is not "working" until its evidence exists. Promote statuses only with evidence.
- Unknown results stay `UNVERIFIED`/`unknown`, never success.

## Commands

```bash
npm ci && npm run build
npm test                  # all workspaces
npm run test:seam2        # SEAM 2.0 packages + API
npm run test:live-v3      # read-only live V3 adapter contract test
npm run lint && npm run format:check
```

## Layout

`packages/finance`, `market-data`, `intents`, `identity`, `notifications`, `protocol-adapters` are the SEAM 2.0
libraries; `services/api` serves them over HTTP; `services/control-plane` is the existing evidence backend;
`packages/console` is the web workspace.
