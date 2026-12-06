# SEAM security model (2.0 additions)

The execution kernel's model is unchanged: see `SECURITY.md`, `docs/SECURITY_GATES.md`, `docs/policy-coverage.md` and
`docs/defi-threat-model.md`. This file covers the SEAM 2.0 layers.

## Custody and authorization

- Self-custodial: no SEAM server holds user keys. Wallets sign exact payloads; SEAM verifies signed bytes against the
  approved request before any broadcast.
- Financial intents (`seam.intent/v1`) are always bounded: total and per-execution spend caps, daily execution count,
  cooldown, slippage ≤ 5 %, fee limit, expiry ≤ 1 year, explicit authorization mode. Bounded automation additionally
  needs a protocol allow-list.
- Approvals bind the intent digest and plan digest plus material parameters. Any change to the plan, network, runtime
  spec, quote age beyond the limit, total spend or fee ceiling invalidates the approval (`revalidateApproval`).
- The spend ledger is idempotent per run key; a retried job cannot spend twice, committed spends cannot be released.
- The engine only reports SUCCEEDED after finality **and** verified outcome; otherwise UNVERIFIED or FAILED.

## AI boundary

- The model can only propose typed actions (`ProposedAction`). `guardProposal` rejects raw calldata and any attempt to
  set policy, limits, allow-lists, authorization, recipients, spenders or approvals, anywhere in the object.
- Proposals outside the intent's assets, protocols, amount or slippage limits are rejected; outside bounded
  automation the user still approves every action. External content is treated as untrusted data.

## Adapter registry

- Capability promotions need evidence on the same network; mainnet states only on mainnet networks.
- Demo mode never signs; testnet execution needs TESTNET_VERIFIED; mainnet execution needs
  MAINNET_EXECUTION_VERIFIED and explicit owner authorization (off by default).
- Kill switch blocks all execution while keeping reads; per-adapter disable acts as a circuit breaker.
- Every change is appended to a hash-chained audit log (`verifyHistory` detects tampering).

## Identity

- Sign-in challenges include domain, audience URI, CAIP-2 chain, address, 128-bit single-use nonce, issuance and expiry
  (≤ 15 min). The nonce is consumed only after a valid signature, so forged attempts cannot burn it.
- Supports sr25519/ed25519 (raw and polkadot.js `<Bytes>` wrapping) and EVM EIP-191 signatures.
- EVM and Substrate accounts are linked only when both keys sign the same statement naming both addresses.
- Session tokens are HMAC-SHA256 with audience, expiry (≤ 7 days), scope (`read-only` vs `signed-in`) and revocation.

## Notifications

- Previews outside the app hide amounts and positions unless the user opts in. Deduplication, cooldowns and quiet
  hours (critical alerts can bypass). Tokens are never included in errors.

## Known limitations

- No independent audit of any SEAM component. Automated tests are not an audit.
- Market data adapters are verified only against mocked responses until API keys are provided.
- Session revocation list is in memory; a persistent store is needed for the multi-user API.

## API service (`services/api`)

- Sessions: HttpOnly, SameSite=Strict, Secure cookie or bearer token; cookie-authenticated writes require the exact
  configured `Origin` (CSRF). CORS allows only that origin.
- Input: JSON only, 64 KiB limit, `__proto__`/`constructor` keys rejected, zod validation; errors never include stacks.
- Per-user isolation: intents are stored per signed-in account; an intent's owner must equal the session account;
  other users get 404, not 403, to avoid revealing existence.
- Per-IP token-bucket rate limit (configurable). Production needs a shared limiter behind the proxy.
