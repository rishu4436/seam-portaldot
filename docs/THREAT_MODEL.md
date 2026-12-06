# Threat model (SEAM 2.0 layers)

Scope: `@seam/intents`, `@seam/shield`, `@seam/protocol-adapters`, `@seam/identity`, `services/api`, `services/worker`.
The kernel's model is in `docs/defi-threat-model.md`, `SECURITY.md` and `docs/SECURITY_GATES.md`; trust boundaries are in
`docs/SECURITY_MODEL.md`.

## Assets to protect

User funds (never held by SEAM), signing authority (wallet or bounded session), intent limits, session tokens, the
spend ledger, adapter registry state, evidence integrity, and user privacy (positions, balances).

## Threats and mitigations

| #   | Threat                                               | Mitigation                                                                                                                            | Status                      |
| --- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| T1  | Malicious or buggy plan signs more than approved     | Approval bound to intent + plan digests and material parameters; revalidated before signing; signed bytes compared with the request   | Tested, testnet-verified    |
| T2  | Replay or double execution after crash/retry         | Idempotent spend ledger keyed by run id; worker lease fencing; keeper run ids per order run                                           | Tested (crash-after-submit) |
| T3  | Stale or manipulated quote                           | Quote age limit, recheck at build, minimum output bound, limit-order floors                                                           | Testnet-verified            |
| T4  | Wrong chain / runtime upgrade                        | Genesis + spec + metadata layout pinning; Shield `WRONG_CHAIN` / `RUNTIME_MISMATCH`                                                   | Tested                      |
| T5  | Unlimited or unknown approvals                       | Shield blocks unlimited approvals by default, warns on unknown delegates; approval discovery and revoke                               | Testnet-verified            |
| T6  | Funds sent to an attacker-chosen recipient           | Shield `UNAUTHORIZED_RECIPIENT` for any recipient that is not the signer or allow-listed                                              | Tested                      |
| T7  | AI agent / prompt injection proposes harmful actions | `guardProposal`: typed actions only, no raw calldata, no policy/limit changes; outside bounded automation every action needs approval | Tested (no LLM wired)       |
| T8  | Session theft / CSRF                                 | HttpOnly SameSite=Strict Secure cookie, origin check on cookie writes, short expiry, revocation                                       | Tested                      |
| T9  | Sign-in replay or cross-domain phishing              | Domain, audience, chain, nonce, expiry in the challenge; nonce consumed only after valid signature                                    | Tested                      |
| T10 | API abuse / DoS                                      | Per-IP token bucket, 64 KiB bodies, cached portfolio reads; production needs a shared limiter and WAF                                 | Partial                     |
| T11 | Compromised adapter or protocol                      | Evidence-gated capability states, per-adapter disable, global kill switch, hash-chained audit log                                     | Tested                      |
| T12 | Data provider outage or bad price                    | Multi-provider fallback, staleness and deviation checks; unpriced assets shown as unpriced                                            | Tested with mocks           |
| T13 | Keeper downtime during volatility                    | Documented: no fill guarantee; stop-loss is a bounded market sell; alerts are not executions                                          | Documented                  |
| T14 | Secret leakage into the public repo or evidence      | `.gitignore` patterns, evidence guard refusing secret-like fields and signer secrets, keystore outside the repo                       | In place                    |
| T15 | Worker file store corrupted or shared by two hosts   | Atomic write + rename; single host per data dir documented; Postgres with row locks needed for multi-host                             | Open for production         |

## Residual risks

No independent audit. In-memory stores in the API (intents, nonces, sessions) lose state on restart. Public RPC rate
limits (HTTP 503) can make reads incomplete; results are labelled incomplete rather than wrong. Testnet pools are thin.
