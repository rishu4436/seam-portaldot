# @seam/api

HTTP API for SEAM 2.0: wallet sign-in, guest calculators, financial intents and market prices. Node 24, no framework.
Deployed on Render's free plan via `render.yaml` (see `docs/DEPLOYMENTS.md`); the intent store is in memory (a Postgres store is on the roadmap).

## Configuration (environment only)

| Variable                              | Required | Purpose                                                           |
| ------------------------------------- | -------- | ----------------------------------------------------------------- |
| `SEAM_SESSION_SECRET`                 | yes      | ≥ 32 random bytes; HMAC key for session tokens. Never commit it.  |
| `SEAM_API_ORIGIN`                     | yes      | exact web origin allowed by CORS/CSRF, e.g. `https://app.example` |
| `SEAM_API_DOMAIN`                     | yes      | domain written into sign-in challenges                            |
| `SEAM_CHAIN_ID`                       | no       | CAIP-2 chain for sign-in; defaults to Portaldot V3 testnet        |
| `COINGECKO_API_KEY`, `COINGECKO_PLAN` | no       | live prices (`demo` or `pro`)                                     |
| `COINMARKETCAP_API_KEY`               | no       | live prices (fallback/second source)                              |
| `PORT`                                | no       | default 8787                                                      |
| `SEAM_INSECURE_COOKIES=1`             | no       | local HTTP development only                                       |

Without market data keys `/v1/markets/prices` returns 503 and `/v1/health` reports the missing variables.

## Routes

| Method   | Path                                                              | Auth    | Notes                                                   |
| -------- | ----------------------------------------------------------------- | ------- | ------------------------------------------------------- |
| GET      | `/v1/health`                                                      | none    |                                                         |
| POST     | `/v1/auth/challenge`                                              | none    | `{address}` → domain/chain-bound message with nonce     |
| POST     | `/v1/auth/verify`                                                 | none    | `{message, signature}` → session cookie + bearer token  |
| POST     | `/v1/auth/logout`                                                 | session | revokes the session                                     |
| GET      | `/v1/me`                                                          | session |                                                         |
| POST     | `/v1/calc/credit` `impermanent-loss` `yield` `refinance` `stress` | none    | exact decimal strings in and out, labelled hypothetical |
| POST     | `/v1/intents/validate`                                            | none    | schema + digest                                         |
| GET/POST | `/v1/intents`                                                     | session | owner must equal the signed-in account                  |
| POST     | `/v1/intents/:id/revoke`                                          | session |                                                         |
| GET      | `/v1/markets/prices?assets=…`                                     | none    | chain-qualified asset ids only                          |

Security: strict CORS, origin check on cookie-authenticated writes, 64 KiB JSON limit, prototype-key rejection, per-IP
rate limit, security headers, no stack traces in errors.

```bash
npm run build -w @seam/api && npm test -w @seam/api
SEAM_SESSION_SECRET=$(openssl rand -hex 32) SEAM_API_ORIGIN=http://localhost:5173 SEAM_API_DOMAIN=localhost \
  SEAM_INSECURE_COOKIES=1 npm start -w @seam/api
```
