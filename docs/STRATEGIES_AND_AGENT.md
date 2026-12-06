# Strategy Marketplace and SEAM Agent

## Strategy Marketplace (`@seam/strategies`, API `/v1/strategies`, `/v1/activations`)

| Capability                 | How it works                                                                                                                                                                      |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Create, save privately     | `POST /v1/strategies` (signed in). New strategies are private drafts; other users get 404.                                                                                        |
| Versions                   | Each version is immutable and pinned by `graphDigest` (sha256 of the canonical graph). Edits add a version.                                                                       |
| Review                     | `@seam/intents` structural validation plus malicious-pattern checks (below). A `block` finding stops publishing and activation. The risk score lists its components.              |
| Publish / share / discover | `publish` (public or unlisted) works only on a reviewed version. `GET /v1/strategies` lists public listings, ranked transparently.                                                |
| Backtest                   | `POST …/backtests` runs on the **server** from the graph and a registered dataset (immutable id + digest). Creators cannot upload results. The same inputs give the same result.  |
| Paper trading              | Forward-only: bars come from a named trusted feed (the worker), only after the session started, strictly ascending. Labeled `paper`.                                              |
| Live record                | Only executions that a receipt verifier confirms (finalized, successful, by the activating account, running the pinned digest). Until a verifier is wired, live recording is off. |
| Customize                  | `fork` copies a visible version into a private strategy with `forkedFrom` lineage. The copy is reviewed again.                                                                    |
| Activate                   | Per user, pinned to one version, risk level acknowledged, user limits only tighter than the strategy's own protection, expiry 1 h–90 d, revocable. Default `explicit-approval`.   |
| No automatic copying       | A creator's newer version shows up as `newerVersion` in the activation status and is never applied. There is no pooled management.                                                |
| Reporting and moderation   | Three distinct reporters hide a listing pending review. Only configured moderators can restore or remove it, with a note, in an append-only log. Creators can't report their own. |

Track records are three separate arrays (`backtests`, paper sessions, `live`) and are never combined into one
number.

**Ranking** (`rankListings`) = safety 35 % (1 − risk score) + evidence 30 % (verified live executions, paper
sessions, SEAM-run backtests) + drawdown control 20 % + freshness 15 %, minus 10 points per open report (capped at
30). Returns are deliberately not an input. Each component is returned with its basis. Other sorts: newest,
lowest drawdown, most verified.

**Malicious-strategy checks.** These block publishing:

- hardcoded EVM or SS58 addresses in params;
- `recipient`, `spender`, `calldata`, `to`, `approve` and similar params;
- `max`, `unlimited` or ≥ 2^128 amounts;
- spending not behind a protection node on every path;
- unsupported protocols, cycles and unreachable nodes;
- text asking for seed phrases or keys;
- guaranteed or risk-free claims;
- prompt-injection phrases.

These warn: external links, automation without approval, slippage above 1 %, and no loss limit.

**Backtestable subset.**

- Triggers: interval, price, volatility.
- Conditions: gt, lt, pct-change, balance, time-window.
- Actions: buy, sell, rebalance, notify.

Other node kinds make a strategy "not backtestable", with the reason; they are not silently skipped. Signals fill at
the next bar's open (no look-ahead; a test checks that changing a later bar doesn't change earlier decisions).

**Not built:** creator subscriptions or licensing (needs legal review, so `creatorFee` is fixed to `none`), pooled
management and automatic copy-trading. Persistence is an in-memory store with an optional JSON snapshot file
(`SEAM_STRATEGIES_FILE`) until the Postgres decision.

## SEAM Agent (`@seam/agent`)

Questions are answered by **deterministic tools**:

- portfolio today, capital allocation;
- interest paid and received, position risk;
- what-if stress, borrowing comparison;
- yield risks, asset moves;
- refinancing comparison for a credit loan;
- drafting a recurring buy, preparing a loan repayment.

All figures come from injected data, and missing data is reported as missing.

- **Non-AI fallback:** a regex router covers every example query from the master prompt. No paid model is needed.
- **Optional LLM routing:** OpenAI, xAI Grok and local OpenAI-compatible servers (Ollama, LM Studio, vLLM),
  Anthropic and Gemini, with user-supplied keys in headers only. The model receives **only the question and the tool
  catalog**, never portfolio data, token metadata or other external content, so injected text in that data cannot
  reach it. It returns `{tool, args}` JSON, validated strictly. Unknown tools, extra keys, forbidden keys (mode,
  limits, permissions, recipient, calldata …), bad args or provider errors fall back to the deterministic router.
- **Modes:** read-only (default), planning, explicit-approval, bounded-automation. The session's mode is set by the
  user, never by the model. Drafting needs planning. Preparing a repayment needs explicit-approval and returns
  **unsigned** exact-amount approve + repay steps for the user's own loan only. The agent never signs. Below
  explicit-approval, wallet steps are stripped from every answer, whatever the tool.
- **Audit:** each question records the router used, the tool, the mode and the outcome.

**HTTP:** `POST /v1/agent/ask` `{question, mode?}` (signed in). It answers from the caller's own V3 portfolio and SEAM
credit loans; the Revive address is derived from the signed-in key. `bounded-automation` is refused over HTTP.
Asset symbols come only from the operator map `SEAM_ASSET_SYMBOLS`, never from on-chain metadata. Checked live on
V3 (read-only): portfolio total, a DUCAT −20 % stress and loan look-ups.

### Refinancing a credit loan (`compare_refinancing`, `GET /v1/credit/loans/:id/refinance`)

SEAM loans carry **fixed interest that is due in full even on early repayment**, so refinancing never reduces the
old loan's cost. It can only buy a **later maturity**: accept an open offer now, use its principal to repay the old loan
in full, and owe the new principal + interest at the new maturity. `compareCreditRefinancing` (in `@seam/credit`)
therefore prices the extension:

- **Extension** = (now + offer duration) − old maturity. An offer that does not extend it is not possible.
- **Extension APR** = new interest ÷ new principal, annualised over the extension only. Options are ranked by it.
- **Cash:** shortfall = outstanding − new principal (own funds needed) or surplus kept.
- **Collateral:** the offer's collateral must be in the wallet **up front**, because the old collateral is released
  only after the old loan is repaid.
- **Feasibility:** same principal token, offer not expired, not the user's own offer, enough balances, and an optional
  user APR limit. If balances can't be read, options are marked feasible, but none is recommended.
- **Not atomic:** two transactions (approve collateral + `take(offer)`, then approve exact outstanding +
  `repay(old, outstanding)`). If the second fails, the user holds both loans until they repay. A claimable
  default is flagged first.

Tests: the Anvil run executes the four returned steps on both the Yul and reference contracts and reconciles balances.
Agent planning mode shows the comparison, explicit-approval adds the unsigned steps, and the API route reads from the
chain. Checked read-only on V3 on 2026-12-07: the 3 loans on the contract are all closed, so there is nothing live to
refinance. A live demo would need about 46 tPOT of storage deposits (request + offer) and was skipped to stay under
the spend cap.

### Memory (user-written preferences)

`GET /v1/agent/memory`, `POST /v1/agent/memory` (a patch; `null` removes a key) and `POST /v1/agent/memory/forget`
(`{keys?}`; omit `keys` to delete everything) work for the signed-in user only.

- **Keys:** `riskTolerance`, `maxBorrowAprBps` (offers above it are flagged), `maxRefinanceAprBps` (refinancing
  options above it are refused), `watchlist` (≤ 20 symbols) and `note` (≤ 280 characters, shown back only). Each key
  has a strict schema; unknown keys are refused, and a record is capped at 2 KB.
- **Who writes:** only the user. No tool writes memory, the model can't, and the agent's `show_memory` tool only
  reads ("what do you remember about me").
- **Models:** memory is never sent to a model, which still receives only the question and the tool catalog.
- **Storage:** in memory, or a mode-600 snapshot via `SEAM_AGENT_MEMORY_FILE`.

### News (fail closed)

`asset_move` reports the measured 24 h change. When a news source is configured (`SEAM_NEWS_PROVIDER=cryptopanic` +
`SEAM_NEWS_API_KEY`) it adds up to 5 headlines from the last 24 hours, each with its source and UTC time.

- Headlines are untrusted: they are normalised and stripped of control characters, markup and link syntax, links
  are https only, and nothing is sent to a model.
- The answer says plainly that headlines may be unrelated and that SEAM does not claim any of them caused the move.
- With no key, the agent says it has no news source. If the provider fails, it says so. It never guesses.

Not built yet: conversation history (only preferences are remembered), the news adapter checked against the live
CryptoPanic API (needs a key), and a model-written summary (deliberately not planned: headlines stay out of models).
