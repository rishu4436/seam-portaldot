# SEAM 2.0 roadmap

Ordered by what is achievable next without external dependencies, then by what needs owner input.

## Next (no external blockers)

1. ~~**API service**~~ done in `services/api` (in-memory store, not deployed): wallet sign-in endpoints on `@seam/identity`, read-only portfolio and market
   endpoints on `@seam/finance` and `@seam/market-data`, intent CRUD and validation, per-user isolation, rate limits.
2. ~~**Worker**~~ done in `services/worker` (file-backed, single host; Postgres/multi-host locks still open): durable scheduler for intents and notifications (locks, retries, idempotency, crash
   recovery), using the existing control-plane persistence pattern; kill switch wired to the adapter registry.
3. **Consumer web app** inside `packages/console` or `apps/web`: Overview, Markets, Trade (native DEX), Portfolio,
   Strategies (graph builder + backtests), Shield (approvals, alerts), Settings; guest mode for research and
   calculators; command palette; loading/empty/stale/error states.
4. **Browser E2E** (Playwright) for guest flows, calculators and native swap review (signing mocked).
5. **More testnet evidence**: policy-blocked plan on chain, runtime-mismatch protection run, strategy-driven execution.
6. Persistent stores for spend ledger, nonce store, session revocation and notification outbox.

## Needs owner input

- CoinGecko and/or CoinMarketCap API keys and plan choice (live market intelligence).
- Telegram bot token / email provider for notifications.
- AI provider choice and keys (agent beyond the deterministic guard).
- Official PortalSwap/iSwap, Bridge Zero and DaaS documentation, addresses and ABIs.
- Hosting budget (staging API + worker + Postgres) and approval to deploy staging.
- Independent security audit before any mainnet execution; explicit mainnet authorization.
