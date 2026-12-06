# API integrations

All provider keys are **server-side only** (never shipped to the browser, never committed; the repo is public).
`providersFromEnv` in `@seam/market-data` builds whatever is configured and reports missing variables by name only.

| Env var                                                                                | Used by                                     | Unlocks                                                                   | Notes                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COINGECKO_API_KEY`                                                                    | `@seam/market-data` `CoinGeckoProvider`     | prices, market cap, volume, 24 h change, OHLC                             | Sent only as `x-cg-pro-api-key` or `x-cg-demo-api-key` header                                                                                                                               |
| `COINGECKO_PLAN`                                                                       | same                                        | `pro` uses `pro-api.coingecko.com`; anything else uses the Demo API       | Rate limits default to plan-appropriate token buckets                                                                                                                                       |
| `COINMARKETCAP_API_KEY`                                                                | `@seam/market-data` `CoinMarketCapProvider` | latest quotes; historical OHLCV on paid plans                             | 403 is surfaced as `unsupported` (plan entitlement), never retried or silently replaced                                                                                                     |
| `SEAM_SESSION_SECRET`                                                                  | `@seam/identity` `SessionSigner`            | signed sessions for the multi-user API                                    | ≥ 32 random characters; rotate to revoke all sessions                                                                                                                                       |
| `SEAM_TELEGRAM_BOT_TOKEN`                                                              | `@seam/notifications` `TelegramTransport`   | Telegram alerts                                                           | Without it the channel is reported as not configured                                                                                                                                        |
| `SEAM_AGENT_PROVIDER`, `SEAM_AGENT_API_KEY`, `SEAM_AGENT_MODEL`, `SEAM_AGENT_BASE_URL` | `services/api` agent route                  | optional model routing (`openai`, `grok`, `anthropic`, `gemini`, `local`) | Unset = deterministic router only; the key is sent only in a header                                                                                                                         |
| `SEAM_STRATEGIES_FILE`, `SEAM_MODERATORS`                                              | `services/api` marketplace                  | snapshot persistence; moderator SS58 list                                 | Snapshot written atomically, mode 600                                                                                                                                                       |
| `SEAM_NEWS_PROVIDER=cryptopanic`, `SEAM_NEWS_API_KEY`, `SEAM_NEWS_PLAN`                | agent `asset_move`                          | dated, attributed headlines (CryptoPanic v2 posts API)                    | Unset = no news source (fail closed); provider set without a key refuses to start. Token is sent as a query parameter (CryptoPanic's only method), so it never appears in logs or responses |
| `SEAM_AGENT_MEMORY_FILE`                                                               | agent memory                                | snapshot of user-written preferences                                      | Written atomically, mode 600                                                                                                                                                                |
| `SEAM_SIGNER`, `SEAM_SIGNER_PASSWORD`                                                  | testnet scripts only                        | funded testnet runs                                                       | Local keystore path; never used by any server                                                                                                                                               |

## Behavior guarantees

- Assets are mapped to provider IDs only through a verified `AssetRegistry` entry (chain + contract); ticker lookups
  are not supported, and conflicting mappings are rejected.
- Missing prices are absent, not zero; stale prices are flagged; disagreement between providers above a threshold is
  reported with the deviation in bps.
- Each call goes through a TTL cache, in-flight dedup, token-bucket rate limiter, timeout, exponential backoff for
  retryable errors (429/5xx/timeout) and a circuit breaker. Auth and plan errors are not retried and do not trip the
  breaker.
- CoinGecko's `/coins/{id}/ohlc` chooses granularity from `days`; SEAM refuses to relabel it as a different interval.
  Volume is unknown from that endpoint, so VWAP refuses to compute from it.
- Attribution (provider, provider update time, fetch time, link) travels with every value.

## Not yet integrated

On-chain intelligence providers and derivatives data. Each needs an owner decision on provider and plan before keys
are requested. The news adapter (CryptoPanic) is implemented and tested with recorded responses only; it is not
TESTNET_VERIFIED until a key is supplied. CryptoPanic's free developer plan is enough for low traffic.

LLM providers (`@seam/agent`: OpenAI, xAI Grok, Anthropic, Gemini, local OpenAI-compatible) are implemented but
optional. Keys are supplied by the user or operator at runtime, are sent only in headers, and the agent works without
any of them.
