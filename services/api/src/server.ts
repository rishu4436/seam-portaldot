/**
 * SEAM API: wallet sign-in, guest calculators, intent validation and per-user intent storage,
 * market prices through configured providers. JSON only, size-limited, rate-limited, strict CORS,
 * no stack traces in responses. Provider keys and the session secret stay server-side.
 */
import { decodeAddress } from "@polkadot/util-crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { ZodError } from "zod";
import {
  AuthError,
  ChallengeIssuer,
  MemoryNonceStore,
  SessionSigner,
  type SessionClaims,
} from "@seam/identity";
import { intentActive, intentDigest, validateIntent } from "@seam/intents";
import {
  PriceAggregator,
  parseAssetKey,
  assetKey,
  formatPrice,
  type MarketDataProvider,
} from "./market.js";
import { HttpError, RateLimiter, parseCookies, readJson, send } from "./http.js";
import {
  creditCalculator,
  impermanentLossCalculator,
  refinanceCalculator,
  stressCalculator,
  yieldCalculator,
} from "./calculators.js";
import { MemoryIntentStore, type IdentityPersistence, type IntentStore } from "./store.js";
import { creditRoute, type CreditReadOptions } from "./credit.js";
import { strategyRoute } from "./strategies.js";
import { agentAsk, memoryRoute, type AgentRouteOptions } from "./agent.js";
import type { StrategyMarketplace } from "@seam/strategies";

export interface ApiOptions {
  domain: string;
  /** Public origin of the web app, also the sign-in audience. */
  origin: string;
  chainId: string;
  /** Public release identifier. Omitted from health unless it is a full Git SHA. */
  sourceCommit?: string;
  sessionSecret: string;
  providers?: MarketDataProvider[];
  missingProviderKeys?: string[];
  intents?: IntentStore;
  now?: () => number;
  rateLimit?: { perMinute: number };
  /** Set false only for local http development. */
  secureCookies?: boolean;
  /** Read-only Portaldot V3 portfolio reader (address -> valuation). Disabled when absent. */
  portfolio?: (address: string) => Promise<unknown>;
  /** Seconds a portfolio read is reused for the same address. */
  portfolioCacheSeconds?: number;
  /** Read-only SEAM P2P credit reader. Deployment list and the unsigned builder work without it. */
  credit?: CreditReadOptions;
  /** Strategy marketplace (in-memory or restored from a snapshot). Routes answer 503 when absent. */
  strategies?: StrategyMarketplace;
  /** SEAM Agent data sources and optional routing model. The route answers 503 when absent. */
  agent?: AgentRouteOptions;
  /** Durable nonces and sessions (Postgres). In memory when absent (sessions end on restart). */
  identity?: IdentityPersistence;
  /** Called after a successful state-changing request in an area, before the response is sent. */
  afterWrite?: (area: "strategies" | "intents" | "memory") => Promise<void>;
  /** Public, read-only status of the persistence layer and worker (for /v1/health and /v1/status). */
  status?: () => Promise<Record<string, unknown>>;
  /**
   * Native DEX pool snapshot (served cached by /v1/markets/pools so browsers do not fan out to the public node).
   * Fresh for `poolsCacheSeconds` (default 30); an older snapshot up to `poolsMaxStaleSeconds` (default 300) is
   * served with `stale: true` while one background refresh runs. Never older than that: fail closed.
   */
  pools?: () => Promise<{ block: number } & Record<string, unknown>>;
  poolsCacheSeconds?: number;
  poolsMaxStaleSeconds?: number;
  /** Assets with reviewed provider mappings (served by /v1/markets/assets). */
  marketAssets?: { asset: string; providers: string[] }[];
}

/** bigint -> decimal string, recursively, so chain values survive JSON. */
export function jsonSafe(v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (Array.isArray(v)) return v.map(jsonSafe);
  if (v && typeof v === "object")
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, jsonSafe(x)]));
  return v;
}

const COOKIE = "seam_session";

export function createApi(o: ApiOptions): {
  server: Server;
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
} {
  const now = o.now ?? Date.now;
  const sourceCommit =
    o.sourceCommit && /^[a-f0-9]{40}$/i.test(o.sourceCommit)
      ? o.sourceCommit.toLowerCase()
      : undefined;
  const portfolioCache = new Map<
    string,
    { at: number; pending: boolean; value: Promise<unknown> }
  >();
  let poolsGood: { at: number; value: { block: number } & Record<string, unknown> } | undefined;
  let poolsInflight: Promise<{ block: number } & Record<string, unknown>> | undefined;
  const refreshPools = () =>
    (poolsInflight ??= o.pools!()
      .then((value) => {
        poolsGood = { at: now(), value };
        return value;
      })
      .finally(() => {
        poolsInflight = undefined;
      }));
  const readPoolsCached = async () => {
    const fresh = (o.poolsCacheSeconds ?? 30) * 1000;
    const maxStale = (o.poolsMaxStaleSeconds ?? 300) * 1000;
    const age = poolsGood ? now() - poolsGood.at : Infinity;
    if (poolsGood && age < fresh)
      return { ...poolsGood.value, cachedAt: poolsGood.at, ageMs: age, stale: false };
    if (poolsGood && age < maxStale) {
      refreshPools().catch(() => {});
      return { ...poolsGood.value, cachedAt: poolsGood.at, ageMs: age, stale: true };
    }
    try {
      const value = await refreshPools();
      return { ...value, cachedAt: poolsGood!.at, ageMs: 0, stale: false };
    } catch {
      throw new HttpError(502, "The Portaldot V3 node could not be read.", "chain-unavailable");
    }
  };
  const issuer = new ChallengeIssuer({
    domain: o.domain,
    audience: o.origin,
    chainId: o.chainId,
    ttlMs: 5 * 60_000,
    store: o.identity
      ? {
          issue: (n, a, e) => o.identity!.issueNonce(n, a, e),
          consume: (n, a, t) => o.identity!.consumeNonce(n, a, t),
        }
      : new MemoryNonceStore(),
    now,
  });
  const sessions = new SessionSigner(o.sessionSecret, now);
  const intents = o.intents ?? new MemoryIntentStore();
  const limiter = new RateLimiter(o.rateLimit?.perMinute ?? 120, 60_000, now);
  const authLimiter = new RateLimiter(20, 60_000, now);
  const aggregator = o.providers?.length
    ? new PriceAggregator({
        providers: o.providers,
        maxAgeMs: 5 * 60_000,
        maxDeviationBps: 200,
        crossCheck: o.providers.length > 1,
        now,
      })
    : null;

  const cors = (req: IncomingMessage): Record<string, string> =>
    req.headers.origin === o.origin
      ? {
          "access-control-allow-origin": o.origin,
          "access-control-allow-credentials": "true",
          vary: "Origin",
        }
      : {};

  // Sessions are resolved once per request (signature, expiry, then the durable revocation check).
  const resolved = new WeakMap<IncomingMessage, SessionClaims | null>();
  async function resolveSession(req: IncomingMessage): Promise<SessionClaims | null> {
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const token = bearer ?? parseCookies(req.headers.cookie)[COOKIE];
    let claims = token ? sessions.verify(token, o.origin) : null;
    if (claims && o.identity && !(await o.identity.sessionActive(claims.sid, now()))) claims = null;
    resolved.set(req, claims);
    return claims;
  }
  function session(req: IncomingMessage): SessionClaims | null {
    return resolved.get(req) ?? null;
  }

  function requireUser(req: IncomingMessage): SessionClaims {
    const s = session(req);
    if (!s || s.scope !== "signed-in")
      throw new HttpError(401, "Sign in with your wallet first.", "unauthenticated");
    return s;
  }

  function checkCsrf(req: IncomingMessage) {
    // Cookie-authenticated writes must come from our origin (bearer tokens are not sent automatically).
    if (!req.headers.authorization && req.headers.cookie && req.headers.origin !== o.origin) {
      throw new HttpError(403, "Cross-site request refused.", "csrf");
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const extra = cors(req);
    try {
      const ip = (req.socket.remoteAddress ?? "unknown").replace(/^::ffff:/, "");
      if (!limiter.take(ip)) throw new HttpError(429, "Too many requests.", "rate-limited");
      const url = new URL(req.url ?? "/", "http://api.local");
      const path = url.pathname;
      const method = req.method ?? "GET";
      if (method === "OPTIONS") {
        res.writeHead(204, {
          ...extra,
          "access-control-allow-methods": "GET,POST",
          "access-control-allow-headers": "content-type,authorization",
          "access-control-max-age": "600",
        });
        res.end();
        return;
      }
      if (method === "POST") checkCsrf(req);
      await resolveSession(req);

      if (method === "GET" && path === "/v1/health") {
        return send(
          res,
          200,
          {
            ok: true,
            chainId: o.chainId,
            sourceCommit,
            marketData: aggregator ? "configured" : "not-configured",
            missingProviderKeys: o.missingProviderKeys ?? [],
            persistence: o.identity ? "postgres" : "memory",
          },
          extra,
        );
      }
      if (method === "GET" && path === "/v1/status") {
        if (!o.status) throw new HttpError(503, "Status is not configured.", "status-unconfigured");
        let body: Record<string, unknown>;
        try {
          body = await o.status();
        } catch {
          throw new HttpError(503, "The database is unavailable.", "db-unavailable");
        }
        return send(res, 200, jsonSafe(body), extra);
      }
      if (method === "POST" && path === "/v1/auth/challenge") {
        if (!authLimiter.take(ip))
          throw new HttpError(429, "Too many sign-in attempts.", "rate-limited");
        const body = (await readJson(req)) as { address?: unknown };
        if (typeof body?.address !== "string")
          throw new HttpError(400, "address is required.", "bad-request");
        const { message, fields } = await issuer.issueAsync(body.address);
        return send(res, 200, { message, nonce: fields.nonce, expiresAt: fields.expiresAt }, extra);
      }
      if (method === "POST" && path === "/v1/auth/verify") {
        if (!authLimiter.take(ip))
          throw new HttpError(429, "Too many sign-in attempts.", "rate-limited");
        const body = (await readJson(req)) as { message?: unknown; signature?: unknown };
        if (typeof body?.message !== "string" || typeof body?.signature !== "string")
          throw new HttpError(400, "message and signature are required.", "bad-request");
        const address = await issuer.verify(body.message, body.signature);
        const { token, claims } = sessions.issue(address, o.origin, "signed-in", 12 * 3_600_000);
        await o.identity?.recordSession({
          sid: claims.sid,
          userId: address,
          scope: claims.scope,
          issuedAt: claims.iat,
          expiresAt: claims.exp,
        });
        const cookie = `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${12 * 3600}${o.secureCookies === false ? "" : "; Secure"}`;
        return send(
          res,
          200,
          { address, token, expiresAt: claims.exp },
          { ...extra, "set-cookie": cookie },
        );
      }
      if (method === "POST" && path === "/v1/auth/logout") {
        const s = session(req);
        if (s) {
          sessions.revoke(s.sid);
          await o.identity?.revokeSession(s.sid, now());
        }
        return send(
          res,
          200,
          { ok: true },
          { ...extra, "set-cookie": `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` },
        );
      }
      if (method === "GET" && path === "/v1/me") {
        const s = requireUser(req);
        return send(res, 200, { address: s.sub, expiresAt: s.exp }, extra);
      }

      if (method === "POST" && path.startsWith("/v1/calc/")) {
        const body = await readJson(req);
        const kind = path.slice("/v1/calc/".length);
        const fn: Record<string, (b: unknown) => unknown> = {
          credit: creditCalculator,
          "impermanent-loss": impermanentLossCalculator,
          yield: yieldCalculator,
          refinance: refinanceCalculator,
          stress: (b) => stressCalculator(b, Math.floor(now() / 1000)),
        };
        if (!fn[kind]) throw new HttpError(404, "Unknown calculator.", "not-found");
        return send(res, 200, { result: fn[kind](body), label: "hypothetical" }, extra);
      }

      if (method === "POST" && path === "/v1/intents/validate") {
        const r = validateIntent(await readJson(req));
        return send(
          res,
          r.ok ? 200 : 422,
          { ok: r.ok, errors: r.errors, digest: r.intent ? intentDigest(r.intent) : undefined },
          extra,
        );
      }
      if (path === "/v1/intents") {
        const user = requireUser(req);
        if (method === "GET") {
          const t = Math.floor(now() / 1000);
          return send(
            res,
            200,
            {
              intents: (await intents.list(user.sub)).map((i) => ({
                ...i,
                status: intentActive(i.intent, t),
              })),
            },
            extra,
          );
        }
        if (method === "POST") {
          const r = validateIntent(await readJson(req));
          if (!r.ok || !r.intent) return send(res, 422, { ok: false, errors: r.errors }, extra);
          if (r.intent.owner.account !== user.sub)
            throw new HttpError(
              403,
              "The intent owner must be the signed-in account.",
              "forbidden",
            );
          const stored = {
            id: randomUUID(),
            userId: user.sub,
            digest: intentDigest(r.intent),
            intent: r.intent,
            createdAt: now(),
          };
          await intents.put(stored);
          await o.afterWrite?.("intents");
          return send(res, 201, stored, extra);
        }
      }
      const revoke = /^\/v1\/intents\/([0-9a-f-]{36})\/revoke$/.exec(path);
      if (method === "POST" && revoke) {
        const user = requireUser(req);
        const existing = await intents.get(user.sub, revoke[1]);
        if (!existing) throw new HttpError(404, "Intent not found.", "not-found");
        existing.intent = { ...existing.intent, revoked: true };
        existing.digest = intentDigest(existing.intent);
        await intents.put(existing);
        await o.afterWrite?.("intents");
        return send(res, 200, existing, extra);
      }

      const pm = path.match(/^\/v1\/portfolio\/v3\/([1-9A-HJ-NP-Za-km-z]{46,50})$/);
      if (method === "GET" && pm) {
        if (!o.portfolio)
          throw new HttpError(503, "Portfolio reads are not configured.", "portfolio-unconfigured");
        const address = pm[1];
        try {
          decodeAddress(address);
        } catch {
          throw new HttpError(400, "Invalid SS58 address.", "bad-address");
        }
        const hit = portfolioCache.get(address);
        const ttl = (o.portfolioCacheSeconds ?? 30) * 1000;
        // A long first read should not trigger another scan on every tab switch. Keep
        // the original start time so slow results get no extra freshness after completion.
        let entry = hit && (hit.pending || now() - hit.at < ttl) ? hit : undefined;
        if (!entry) {
          const fresh = { at: now(), pending: true, value: o.portfolio(address).then(jsonSafe) };
          portfolioCache.set(address, fresh);
          fresh.value.then(
            () => {
              fresh.pending = false;
            },
            () => {
              if (portfolioCache.get(address) === fresh) portfolioCache.delete(address);
            },
          );
          entry = fresh;
          if (portfolioCache.size > 500) portfolioCache.delete(portfolioCache.keys().next().value!);
        }
        let value: unknown;
        try {
          value = await entry.value;
        } catch {
          throw new HttpError(502, "The Portaldot V3 node could not be read.", "chain-unavailable");
        }
        return send(res, 200, { portfolio: value, label: "testnet, read-only" }, extra);
      }

      if (method === "GET" && path === "/v1/markets/pools") {
        if (!o.pools) throw new HttpError(404, "Pool reads are not configured.", "not-configured");
        const snap = await readPoolsCached();
        return send(res, 200, snap, extra);
      }
      if (method === "GET" && path === "/v1/markets/assets") {
        return send(
          res,
          200,
          {
            assets: o.marketAssets ?? [],
            configuredProviders: (o.providers ?? []).map((p) => p.id),
            missingProviderKeys: o.missingProviderKeys ?? [],
            note: "Portaldot assets are not listed by CoinGecko or CoinMarketCap; their prices come only from on-chain venues.",
          },
          extra,
        );
      }
      if (method === "GET" && path === "/v1/markets/prices") {
        if (!aggregator)
          throw new HttpError(
            503,
            "Market data is not configured on this server.",
            "market-data-unconfigured",
          );
        const keys = (url.searchParams.get("assets") ?? "").split(",").filter(Boolean);
        if (keys.length === 0 || keys.length > 25)
          throw new HttpError(400, "Pass 1-25 chain-qualified asset keys.", "bad-request");
        const assets = keys.map((k) => {
          try {
            return parseAssetKey(k);
          } catch {
            throw new HttpError(
              400,
              `Invalid asset key ${k}. Tickers are not accepted.`,
              "bad-asset",
            );
          }
        });
        const result = await aggregator.prices(assets);
        return send(
          res,
          200,
          { prices: assets.map((a) => formatPrice(assetKey(a), result.get(assetKey(a))!)) },
          extra,
        );
      }

      if (method === "POST" && path === "/v1/agent/ask") {
        const user = requireUser(req).sub;
        if (!o.agent)
          throw new HttpError(503, "The agent is not configured.", "agent-unconfigured");
        const out = await agentAsk(o.agent, user, await readJson(req), Math.floor(now() / 1000));
        return send(res, 200, jsonSafe(out), extra);
      }
      if (path.startsWith("/v1/agent/memory")) {
        const out = await memoryRoute(
          o.agent,
          method,
          path,
          () => requireUser(req).sub,
          () => readJson(req),
        );
        if (out !== undefined) {
          if (method !== "GET") await o.afterWrite?.("memory");
          return send(res, 200, jsonSafe(out), extra);
        }
      }
      if (
        path.startsWith("/v1/strategies") ||
        path.startsWith("/v1/activations") ||
        path.startsWith("/v1/paper/")
      ) {
        const out = await strategyRoute(
          method,
          path,
          url.searchParams,
          o.strategies,
          () => requireUser(req).sub,
          () => {
            const s = session(req);
            return s && s.scope === "signed-in" ? s.sub : null;
          },
          () => readJson(req),
          () => Math.floor(now() / 1000),
        );
        if (out !== undefined) {
          if (method !== "GET") await o.afterWrite?.("strategies");
          return send(res, 200, jsonSafe(out), extra);
        }
      }
      if (path.startsWith("/v1/credit/")) {
        const out = await creditRoute(
          method,
          path,
          o.credit,
          () => readJson(req),
          () => BigInt(Math.floor(now() / 1000)),
        );
        if (out !== undefined) return send(res, 200, jsonSafe(out), extra);
      }

      throw new HttpError(404, "Route not found.", "not-found");
    } catch (e) {
      if (e instanceof HttpError)
        return send(res, e.status, { error: e.code, message: e.message }, extra);
      if (e instanceof AuthError)
        return send(res, 401, { error: e.code, message: e.message }, extra);
      if (e instanceof ZodError)
        return send(
          res,
          422,
          {
            error: "invalid-input",
            issues: e.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
          },
          extra,
        );
      if (e instanceof Error && e.name === "DecimalError")
        return send(res, 422, { error: "invalid-input", message: e.message }, extra);
      return send(res, 500, { error: "internal", message: "Unexpected error." }, extra);
    }
  }

  return { server: createServer((req, res) => void handle(req, res)), handle };
}
