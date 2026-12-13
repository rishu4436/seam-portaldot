import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady } from "@polkadot/util-crypto";
import { stringToU8a, u8aToHex } from "@polkadot/util";
import type { MarketDataProvider } from "@seam/market-data";
import { createApi } from "../src/index.js";
import { StrategyMarketplace } from "@seam/strategies";

const ORIGIN = "https://app.seam.test";
const CHAIN = "polkadot:d4f9acbcf7f52388d8b095abe3c198d1";
let base = "";
let close: () => void;
let alice: ReturnType<Keyring["addFromUri"]>;
let bob: ReturnType<Keyring["addFromUri"]>;

const provider: MarketDataProvider = {
  id: "fake",
  getPrices: async (assets) =>
    assets
      .filter((a) => a.reference === "60")
      .map((a) => ({
        asset: a,
        priceUsdWad: 3000n * 10n ** 18n,
        attribution: { provider: "fake", fetchedAt: Date.now(), providerUpdatedAt: Date.now() },
      })),
  getOhlcv: async () => {
    throw new Error("n/a");
  },
};

beforeAll(async () => {
  await cryptoWaitReady();
  const kr = new Keyring({ type: "sr25519", ss58Format: 42 });
  alice = kr.addFromUri("//SeamApiAlice");
  bob = kr.addFromUri("//SeamApiBob");
  const { server } = createApi({
    domain: "app.seam.test",
    origin: ORIGIN,
    chainId: CHAIN,
    sessionSecret: "s".repeat(40),
    providers: [provider],
    rateLimit: { perMinute: 1000 },
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterAll(() => close());

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
    body: JSON.stringify(body),
  });

// Sessions last 12 h, so one sign-in per key serves the whole file (the server allows 20 sign-ins a minute).
const tokens = new Map<string, string>();
async function signIn(pair: typeof alice): Promise<string> {
  const hit = tokens.get(pair.address);
  if (hit) return hit;
  const t = await freshSignIn(pair);
  tokens.set(pair.address, t);
  return t;
}
async function freshSignIn(pair: typeof alice): Promise<string> {
  const c = await (await post("/v1/auth/challenge", { address: pair.address })).json();
  const r = await post("/v1/auth/verify", {
    message: c.message,
    signature: u8aToHex(pair.sign(stringToU8a(c.message))),
  });
  expect(r.status).toBe(200);
  expect(r.headers.get("set-cookie")).toMatch(/HttpOnly; SameSite=Strict.*Secure/);
  return (await r.json()).token;
}

const intentFor = (owner: string) => ({
  version: "seam.intent/v1",
  owner: { account: owner, network: "portaldot-v3-testnet" },
  strategyId: "dca",
  network: CHAIN,
  allowedAssets: [`${CHAIN}/native:0`, `${CHAIN}/asset:8801000`],
  allowedProtocols: ["portaldot-native-dex"],
  objective: {
    kind: "accumulate",
    buyAsset: `${CHAIN}/asset:8801000`,
    payAsset: `${CHAIN}/native:0`,
    amountPerExecution: "100",
  },
  initialCapital: "1000",
  capitalAsset: `${CHAIN}/native:0`,
  limits: {
    maxSpendTotal: "500",
    maxSpendPerExecution: "100",
    maxExecutionsPerDay: 1,
    maxSlippageBps: 100,
    maxFeeBps: 100,
    cooldownSeconds: 3600,
  },
  schedule: { everySeconds: 86400 },
  authorization: "explicit-approval",
  createdAt: Math.floor(Date.now() / 1000) - 10,
  expiresAt: Math.floor(Date.now() / 1000) + 86400,
  expectedOutcome: "test",
});

describe("SEAM API", () => {
  it("serves health with security headers", async () => {
    const r = await fetch(base + "/v1/health");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    const health = await r.json();
    expect(health.marketData).toBe("configured");
    expect(health).not.toHaveProperty("sourceCommit");
  });

  it.each([
    ["Ab12".repeat(10), "ab12".repeat(10)],
    ["123abcd", undefined],
    ["z".repeat(40), undefined],
    ["a".repeat(40) + "extra", undefined],
  ] as const)("only exposes full Git SHAs in health (%s)", async (sourceCommit, expected) => {
    const { server } = createApi({
      domain: "app.seam.test",
      origin: ORIGIN,
      chainId: CHAIN,
      sessionSecret: "s".repeat(40),
      sourceCommit,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const health = await (await fetch(`http://127.0.0.1:${port}/v1/health`)).json();
      expect(health.ok).toBe(true);
      expect(health.sourceCommit).toBe(expected);
    } finally {
      server.close();
    }
  });

  it("signs in with a wallet signature, rejects replay and wrong signer", async () => {
    const token = await signIn(alice);
    const me = await fetch(base + "/v1/me", { headers: { authorization: `Bearer ${token}` } });
    expect((await me.json()).address).toBe(alice.address);
    const c = await (await post("/v1/auth/challenge", { address: alice.address })).json();
    const forged = await post("/v1/auth/verify", {
      message: c.message,
      signature: u8aToHex(bob.sign(stringToU8a(c.message))),
    });
    expect(forged.status).toBe(401);
    const sig = u8aToHex(alice.sign(stringToU8a(c.message)));
    expect((await post("/v1/auth/verify", { message: c.message, signature: sig })).status).toBe(
      200,
    );
    const replay = await post("/v1/auth/verify", { message: c.message, signature: sig });
    expect(replay.status).toBe(401);
    expect((await replay.json()).error).toBe("nonce-reused");
    expect((await fetch(base + "/v1/me")).status).toBe(401);
  });

  it("isolates intents per user and enforces ownership", async () => {
    const a = await signIn(alice);
    const b = await signIn(bob);
    const auth = (t: string) => ({ authorization: `Bearer ${t}` });
    expect((await post("/v1/intents", intentFor(bob.address), auth(a))).status).toBe(403);
    const created = await post("/v1/intents", intentFor(alice.address), auth(a));
    expect(created.status).toBe(201);
    const { id } = await created.json();
    expect(
      (await (await fetch(base + "/v1/intents", { headers: auth(b) })).json()).intents,
    ).toHaveLength(0);
    expect((await post(`/v1/intents/${id}/revoke`, {}, auth(b))).status).toBe(404);
    const revoked = await post(`/v1/intents/${id}/revoke`, {}, auth(a));
    expect((await revoked.json()).intent.revoked).toBe(true);
    const list = await (await fetch(base + "/v1/intents", { headers: auth(a) })).json();
    expect(list.intents[0].status).toEqual({ active: false, reason: "revoked" });
    const bad = await post(
      "/v1/intents",
      {
        ...intentFor(alice.address),
        limits: { ...intentFor(alice.address).limits, maxSlippageBps: 9000 },
      },
      auth(a),
    );
    expect(bad.status).toBe(422);
  });

  it("refuses cross-site cookie writes and non-JSON or oversized bodies", async () => {
    const token = await signIn(alice);
    const csrf = await fetch(base + "/v1/intents", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `seam_session=${token}`,
        origin: "https://evil.test",
      },
      body: "{}",
    });
    expect(csrf.status).toBe(403);
    expect(
      (
        await fetch(base + "/v1/calc/yield", {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: "x",
        })
      ).status,
    ).toBe(415);
    expect((await post("/v1/calc/yield", "x".repeat(70_000))).status).toBe(413);
    const proto = await fetch(base + "/v1/intents/validate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"__proto__":{"admin":true}}',
    });
    expect(proto.status).toBe(400);
  });

  it("runs guest calculators with exact decimals", async () => {
    const credit = await (
      await post("/v1/calc/credit", {
        collateral: [
          {
            assetId: "eth",
            amount: "10",
            decimals: 18,
            price: "2000",
            ltvBps: 8000,
            liquidationThresholdBps: 8250,
          },
        ],
        debt: [{ assetId: "usdc", amount: "10000", decimals: 6, price: "1" }],
      })
    ).json();
    expect(credit.result).toMatchObject({
      healthFactor: "1.65",
      currentLtvBps: 5000,
      availableToBorrow: "6000",
    });
    expect(credit.result.liquidationPrices.eth).toBe("1212.12121212");
    expect(credit.label).toBe("hypothetical");
    expect(
      (
        await (
          await post("/v1/calc/impermanent-loss", { entryPrice: "100", currentPrice: "400" })
        ).json()
      ).result.impermanentLoss,
    ).toBe("-0.2");
    expect(
      (
        await (
          await post("/v1/calc/yield", { apr: "0.1", periodsPerYear: 365, principal: "1000" })
        ).json()
      ).result.apy,
    ).toBe("0.10515578");
    const stress = await (
      await post("/v1/calc/stress", {
        holdings: [{ assetId: "eth", amount: "1", price: "1000" }],
        scenarios: [{ name: "-30%", shocks: { eth: "0.7" } }],
      })
    ).json();
    expect(stress.result[0]).toMatchObject({ change: "-300", changeBps: -3000 });
    const r = await post("/v1/calc/credit", {
      collateral: [
        {
          assetId: "x",
          amount: "1e5",
          decimals: 18,
          price: "1",
          ltvBps: 1,
          liquidationThresholdBps: 2,
        },
      ],
      debt: [],
    });
    expect(r.status).toBe(422);
    expect((await post("/v1/calc/nope", {})).status).toBe(404);
  });

  it("returns prices only for chain-qualified assets and marks unavailable ones", async () => {
    const r = await (
      await fetch(
        base +
          "/v1/markets/prices?assets=eip155:1/slip44:60,eip155:1/erc20:0x0000000000000000000000000000000000000001",
      )
    ).json();
    expect(r.prices[0]).toMatchObject({ status: "ok", priceUsd: "3000" });
    expect(r.prices[1]).toMatchObject({ status: "unavailable", priceUsd: null });
    expect((await fetch(base + "/v1/markets/prices?assets=ETH")).status).toBe(400);
  });

  it("validates intents for guests and rate limits", async () => {
    const v = await post("/v1/intents/validate", intentFor(alice.address));
    expect((await v.json()).digest).toMatch(/^0x[0-9a-f]{64}$/);
    const { server } = createApi({
      domain: "x.test",
      origin: ORIGIN,
      chainId: CHAIN,
      sessionSecret: "s".repeat(40),
      rateLimit: { perMinute: 2 },
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const b = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const codes = [];
    for (let i = 0; i < 3; i += 1) codes.push((await fetch(b + "/v1/health")).status);
    expect(codes).toEqual([200, 200, 429]);
    expect((await fetch(b + "/v1/markets/prices?assets=eip155:1/slip44:60")).status).toBe(429);
    server.close();
  });
});

describe("portfolio route", () => {
  it("validates addresses, caches reads, serializes bigints and maps chain errors", async () => {
    let calls = 0;
    let fail = false;
    const { server } = createApi({
      domain: "x.test",
      origin: ORIGIN,
      chainId: CHAIN,
      sessionSecret: "s".repeat(40),
      rateLimit: { perMinute: 1000 },
      portfolio: async (address) => {
        calls += 1;
        if (fail) throw new Error("node down");
        return { address, holdings: [{ amount: 12345678901234567890n }] };
      },
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const b = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const r1 = await (await fetch(`${b}/v1/portfolio/v3/${alice.address}`)).json();
    expect(r1.portfolio.holdings[0].amount).toBe("12345678901234567890");
    expect(r1.label).toBe("testnet, read-only");
    await fetch(`${b}/v1/portfolio/v3/${alice.address}`);
    expect(calls).toBe(1);
    const bad = "5" + "1".repeat(47);
    expect((await fetch(`${b}/v1/portfolio/v3/${bad}`)).status).toBe(400);
    fail = true;
    expect((await fetch(`${b}/v1/portfolio/v3/${bob.address}`)).status).toBe(502);
    fail = false;
    const retry = await (await fetch(`${b}/v1/portfolio/v3/${bob.address}`)).json();
    expect(retry.portfolio.address).toBe(bob.address);
    server.close();
    expect((await fetch(`${base}/v1/portfolio/v3/${alice.address}`)).status).toBe(503);
  });

  it("shares a slow in-flight read only for the same address without extending its TTL", async () => {
    let t = 1_800_000_000_000;
    let calls = 0;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const reading = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { server } = createApi({
      domain: "x.test",
      origin: ORIGIN,
      chainId: CHAIN,
      sessionSecret: "s".repeat(40),
      now: () => t,
      portfolio: async (address) => {
        const n = ++calls;
        if (n === 1) {
          started();
          await pending;
        }
        return { address, n };
      },
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const get = async (address: string) => {
      const b = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      return (await (await fetch(`${b}/v1/portfolio/v3/${address}`)).json()).portfolio;
    };
    try {
      const first = get(alice.address);
      await reading;
      t += 31_000;
      expect(await get(bob.address)).toEqual({ address: bob.address, n: 2 });
      // Let the second request reach the handler before resuming the held read.
      server.once("request", () => setImmediate(release));
      expect(await get(alice.address)).toEqual(await first);
      expect(calls).toBe(2);
      expect(await get(alice.address)).toEqual({ address: alice.address, n: 3 });
    } finally {
      release();
      server.close();
    }
  });
});

describe("pools route", () => {
  it("serves one cached snapshot, refreshes stale ones in the background and fails closed when too old", async () => {
    let t = 1_800_000_000_000;
    let calls = 0;
    let fail = false;
    const { server } = createApi({
      domain: "x.test",
      origin: ORIGIN,
      chainId: CHAIN,
      sessionSecret: "s".repeat(40),
      rateLimit: { perMinute: 1000 },
      now: () => t,
      pools: async () => {
        calls += 1;
        if (fail) throw new Error("node down");
        return { pools: [{ assetId: 272431, nativeReserve: "1" }], block: 100 + calls };
      },
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const b = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const get = () => fetch(`${b}/v1/markets/pools`, { headers: { origin: ORIGIN } });
    const [a1, a2] = await Promise.all([get(), get()]);
    expect(a1.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    const j1 = await a1.json();
    expect(j1).toMatchObject({ block: 101, stale: false });
    expect((await a2.json()).block).toBe(101);
    expect(calls).toBe(1); // single flight
    t += 60_000; // older than 30 s: served stale while one refresh runs
    expect(await (await get()).json()).toMatchObject({ block: 101, stale: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(await (await get()).json()).toMatchObject({ block: 102, stale: false });
    fail = true;
    t += 400_000; // beyond max staleness and the node is down: fail closed
    expect((await get()).status).toBe(502);
    server.close();
  });
});

describe("credit routes", () => {
  it("lists deployments, builds exact unsigned calls, reads loans and fails closed", async () => {
    let fail = false;
    const view = { id: 7n, state: "active", phase: "current", principal: 1000n };
    const { server } = createApi({
      domain: "x.test",
      origin: ORIGIN,
      chainId: CHAIN,
      sessionSecret: "s".repeat(40),
      rateLimit: { perMinute: 1000 },
      now: () => 1_800_000_000_000,
      credit: {
        chainId: 420420777,
        loan: async (id) => {
          if (fail) throw new Error("rpc down");
          return (id === 7n ? view : { id, state: "none" }) as never;
        },
        loansOf: async () => [view as never],
      },
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const b = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const p = (body: unknown) =>
      fetch(`${b}/v1/credit/build`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify(body),
      });

    const deps = await (await fetch(`${b}/v1/credit/deployments`)).json();
    expect(deps.deployments[0].credit).toBe("0x635c63e571ed25dd498582cf3a7b6e6214616764");

    const good = {
      chainId: 420420777,
      kind: "request",
      principalAssetId: 806707,
      collateralAssetId: 806708,
      principal: "1000",
      interest: "25",
      collateral: "1500",
      durationSec: "3600",
      gracePeriodSec: "600",
      openForSec: "3600",
    };
    const r = await p(good);
    expect(r.status).toBe(200);
    const { build } = await r.json();
    expect(build.unsigned).toBe(true);
    expect(build.steps).toHaveLength(2);
    // exact approval of the collateral (1500 = 0x5dc) to the credit contract, on the collateral precompile
    expect(build.steps[0].to).toBe("0x000c4f3400000000000000000000000000010000");
    expect(build.steps[0].data.endsWith("5dc")).toBe(true);
    expect(build.steps[1].data.slice(0, 10)).toBe("0x4d371af2");
    expect(build.terms.openUntil).toBe(String(1_800_000_000n + 3600n));

    expect((await p({ ...good, chainId: 1 })).status).toBe(422); // no deployment: fail closed
    expect((await p({ ...good, principalAssetId: 8801000 })).status).toBe(422); // unverified asset
    expect((await p({ ...good, collateralAssetId: 806707 })).status).toBe(422); // same token
    expect((await p({ ...good, durationSec: "5" })).status).toBe(422);
    expect((await p({ ...good, extra: 1 })).status).toBe(422); // strict schema
    expect((await p({ ...good, principal: "-1" })).status).toBe(422);

    const l = await (await fetch(`${b}/v1/credit/loans/7`)).json();
    expect(l.loan.principal).toBe("1000");
    expect((await fetch(`${b}/v1/credit/loans/8`)).status).toBe(404);
    expect((await fetch(`${b}/v1/credit/loans/0`)).status).toBe(404);
    const mine = await (
      await fetch(`${b}/v1/credit/accounts/0x81ed1dfbec067703fdca3daa7efcbeff4ba101ec/loans`)
    ).json();
    expect(mine.loans).toHaveLength(1);
    fail = true;
    expect((await fetch(`${b}/v1/credit/loans/7`)).status).toBe(502);
    server.close();
    // the shared server has no credit reader configured
    expect((await fetch(`${base}/v1/credit/loans/7`)).status).toBe(503);
  });
});

describe("credit refinancing route", () => {
  it("compares open offers for an active loan from chain reads; unsigned steps; fails closed", async () => {
    const P = "0x000c4f3300000000000000000000000000010000" as const;
    const C = "0x000c4f3400000000000000000000000000010000" as const;
    const NOW = 1_800_000_000n;
    const lv = {
      kind: "request",
      state: "active",
      phase: "current",
      borrower: "0x81ed1dfbec067703fdca3daa7efcbeff4ba101ec",
      lender: "0x3ff56307212d525628832b35de2150ac04a0decf",
      principalToken: P,
      collateralToken: C,
      principal: 1000n,
      interest: 25n,
      collateral: 1500n,
      repaid: 0n,
      totalDue: 1025n,
      outstanding: 1025n,
      aprBps: null,
      maturity: NOW + 3600n,
      claimableAt: NOW + 4201n,
      secondsToMaturity: 3600n,
      duration: 3600n,
      gracePeriod: 600n,
      openUntil: 0n,
      riskNotes: [],
    };
    const loans: Record<string, unknown> = {
      "7": { ...lv, id: 7n },
      "9": { ...lv, id: 9n, state: "repaid", phase: "repaid", outstanding: 0n },
    };
    const offer = {
      ...lv,
      id: 11n,
      kind: "offer",
      state: "open",
      phase: "open",
      borrower: null,
      principal: 1100n,
      interest: 30n,
      duration: 30n * 86400n,
      openUntil: NOW + 3600n,
      maturity: null,
    };
    const { server } = createApi({
      domain: "x.test",
      origin: ORIGIN,
      chainId: CHAIN,
      sessionSecret: "s".repeat(40),
      rateLimit: { perMinute: 1000 },
      now: () => Number(NOW) * 1000,
      credit: {
        chainId: 420420777,
        contract: "0x635c63e571ed25dd498582cf3a7b6e6214616764",
        loan: async (id) => (loans[String(id)] ?? { id, state: "none" }) as never,
        loansOf: async () => [],
        market: async () => [offer as never],
        tokenBalance: async () => 5000n,
      },
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const b = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const r = await fetch(`${b}/v1/credit/loans/7/refinance`);
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.unsigned).toBe(true);
    expect(j.comparison.best).toBe("11");
    expect(j.comparison.atomic).toBe(false);
    expect(j.comparison.options[0].cashSurplus).toBe("75");
    expect(j.comparison.options[0].steps.map((s: { data: string }) => s.data.slice(0, 10))).toEqual(
      ["0x095ea7b3", "0x4fd9efc4", "0x095ea7b3", "0xd8aed145"],
    );
    expect((await fetch(`${b}/v1/credit/loans/9/refinance`)).status).toBe(409);
    expect((await fetch(`${b}/v1/credit/loans/8/refinance`)).status).toBe(404);
    server.close();
    expect((await fetch(`${base}/v1/credit/loans/7/refinance`)).status).toBe(503);
  });
});

describe("strategy marketplace routes", () => {
  it("signed-in writes, private drafts, server-side backtests, ranked discovery, pinned activation", async () => {
    const m = new StrategyMarketplace({
      validation: {
        supportedProtocols: ["portaldot-native-dex"],
        maxSpendCeiling: 10n ** 24n,
        minCooldownSeconds: 300,
      },
      now: () => 1_700_000_000 + 400 * 3600,
      paperFeeds: ["seam-worker"],
    });
    const bars = Array.from({ length: 240 }, (_, i) => {
      const c = 100 * (1 + 0.05 * Math.sin(i / 12));
      return { t: 1_700_000_000 + i * 3600, o: c, h: c * 1.001, l: c * 0.999, c };
    });
    m.registerDataset({
      id: "ducat-tpot-1h",
      source: "fixture",
      quoteDecimals: 6,
      barSeconds: 3600,
      bars,
    });
    const { server } = createApi({
      domain: "app.seam.test",
      origin: ORIGIN,
      chainId: CHAIN,
      sessionSecret: "s".repeat(40),
      rateLimit: { perMinute: 1000 },
      strategies: m,
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const b = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const [ta, tb] = [await signIn(alice), await signIn(bob)];
    const req = (path: string, token?: string, body?: unknown) =>
      fetch(b + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const graph = {
      nodes: [
        { id: "t", type: "trigger", kind: "interval", params: { everySeconds: 86400 } },
        {
          id: "p",
          type: "protection",
          config: {
            maxSpend: "500000000",
            maxLossBps: 1000,
            maxSlippageBps: 50,
            dailyLimit: 2,
            cooldownSeconds: 3600,
            manualApproval: true,
          },
        },
        {
          id: "a",
          type: "action",
          kind: "buy",
          protocol: "portaldot-native-dex",
          params: { quoteAmount: "100000000" },
        },
      ],
      edges: [
        { from: "t", to: "p" },
        { from: "p", to: "a" },
      ],
    };
    const create = {
      id: "daily-dca",
      title: "Daily DCA",
      description: "Buys daily within a cap.",
      objective: "accumulate",
      graph,
    };
    expect((await req("/v1/strategies", undefined, create)).status).toBe(401);
    expect((await req("/v1/strategies", ta, { ...create, extra: 1 })).status).toBe(422);
    const c = await req("/v1/strategies", ta, create);
    expect(c.status).toBe(200);
    expect((await c.json()).strategy.creator).toBe(alice.address);
    expect((await req("/v1/strategies/daily-dca", tb)).status).toBe(404); // private draft
    expect(
      (await req("/v1/strategies/daily-dca/publish", tb, { version: 1, visibility: "public" }))
        .status,
    ).toBe(404);
    expect(
      (await req("/v1/strategies/daily-dca/publish", ta, { version: 1, visibility: "public" }))
        .status,
    ).toBe(200);
    const bt = await (
      await req("/v1/strategies/daily-dca/backtests", undefined, {
        version: 1,
        datasetId: "ducat-tpot-1h",
        initialQuote: 1000,
        feeBps: 30,
        slippageBps: 20,
      })
    ).json();
    expect(bt.backtest.computedBy).toBe("seam");
    expect(bt.backtest.result.fills).toHaveLength(5);
    const list = await (await req("/v1/strategies")).json();
    expect(list.strategies[0].id).toBe("daily-dca");
    expect(list.ranking).toMatch(/returns are not a ranking input/);
    const detail = await (await req("/v1/strategies/daily-dca")).json();
    expect(detail.trackRecords.note).toMatch(/never combined/);
    const act = {
      version: 1,
      acknowledgeRisk: detail.strategy.versions[0].review.riskLevel,
      limits: {
        maxSpendTotal: "200000000",
        maxSpendPerExecution: "100000000",
        maxSlippageBps: 50,
        maxExecutionsPerDay: 1,
      },
      durationSeconds: 86400,
    };
    const a = await (await req("/v1/strategies/daily-dca/activate", tb, act)).json();
    expect(a.activation.owner).toBe(bob.address);
    expect(a.unsigned).toBe(true);
    expect((await (await req("/v1/activations", ta)).json()).activations).toHaveLength(0);
    const s = await (await req(`/v1/activations/${a.activation.id}`, tb)).json();
    expect(s.status.runnable).toBe(true);
    expect((await req(`/v1/activations/${a.activation.id}/revoke`, ta, {})).status).toBe(404);
    expect((await req(`/v1/activations/${a.activation.id}/revoke`, tb, {})).status).toBe(200);
    expect((await req("/v1/strategies/daily-dca/report", ta, { reason: "mine" })).status).toBe(422);
    expect((await req("/v1/strategies/daily-dca/report", tb, { reason: "looks odd" })).status).toBe(
      200,
    );
    expect((await req("/v1/strategies?sort=highest-return")).status).toBe(400);
    // Paper trading: sessions are per user; bars come only from the worker feed (no client route).
    const paper = { version: 1, initialQuote: 1000, feeBps: 30, slippageBps: 20 };
    expect((await req("/v1/strategies/daily-dca/paper", undefined, paper)).status).toBe(401);
    expect((await req("/v1/strategies/daily-dca/paper", tb, { ...paper, feed: "x" })).status).toBe(
      422,
    );
    const ps = (await (await req("/v1/strategies/daily-dca/paper", tb, paper)).json()).session;
    expect(ps).toMatchObject({
      label: "paper",
      feed: "seam-worker",
      mine: true,
      bars: 0,
      result: null,
    });
    expect((await req("/v1/strategies/daily-dca/paper-bars", tb, { t: 1 })).status).toBe(404);
    const t0 = 1_700_000_000 + 400 * 3600;
    for (const [i, c] of [100, 101, 99, 102].entries())
      m.paperBar("seam-worker", ps.id, { t: t0 + i * 10, o: c, h: c, l: c, c });
    const pl = await (await req("/v1/strategies/daily-dca/paper", tb)).json();
    expect(pl.sessions).toHaveLength(1);
    expect(pl.sessions[0]).toMatchObject({ bars: 4, lastBarAt: t0 + 30, stoppedAt: null });
    expect(pl.sessions[0].result.label).toBe("paper");
    expect(pl.note).toMatch(/no real orders/);
    expect((await req(`/v1/paper/${ps.id}/stop`, ta, {})).status).toBe(404);
    const stopped = await (await req(`/v1/paper/${ps.id}/stop`, tb, {})).json();
    expect(stopped.session.stoppedAt).toBe(t0);
    expect((await req("/v1/strategies/daily-dca/paper")).status).toBe(401);
    server.close();
    expect((await fetch(`${base}/v1/strategies`)).status).toBe(503);
  });
});

describe("agent route", () => {
  it("answers signed-in users from their own data, caps the mode and never signs", async () => {
    const { reviveH160 } = await import("../src/agent.js");
    expect(reviveH160("5ExjaoAwuDG42GbnX6GQBdhNugSv59nXj2HKiUXoS7qkhFV1")).toBe(
      "0x81ed1dfbec067703fdca3daa7efcbeff4ba101ec",
    );
    const seen: string[] = [];
    const { server } = createApi({
      domain: "app.seam.test",
      origin: ORIGIN,
      chainId: CHAIN,
      sessionSecret: "s".repeat(40),
      rateLimit: { perMinute: 1000 },
      agent: {
        dataFor: ({ ss58, h160 }) => {
          seen.push(`${ss58}|${h160}`);
          return {
            portfolio: async () => ({
              valueUnit: "tPOT",
              valueDecimals: 0,
              asOf: 1,
              source: "fixture",
              holdings: [
                { asset: "n", symbol: "tPOT", decimals: 0, amount: 80n, value: 80n },
                { asset: "d", symbol: "DUCAT", decimals: 0, amount: 5n, value: 20n },
              ],
            }),
            account: { evmAddress: h160 },
          };
        },
      },
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const b = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const token = await signIn(alice);
    const ask = (body: unknown, t: string | null = token) =>
      fetch(`${b}/v1/agent/ask`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          ...(t ? { authorization: `Bearer ${t}` } : {}),
        },
        body: JSON.stringify(body),
      });
    expect((await ask({ question: "What if DUCAT falls 20%?" }, null)).status).toBe(401);
    const r = await (await ask({ question: "What if DUCAT falls 20%?" })).json();
    expect(r.answer.lines).toEqual(["Portfolio now: 100 tPOT.", "After the move: 96 tPOT (-4)."]);
    expect(r.answer.router).toBe("deterministic");
    expect(r.audit.outcome).toBe("answered");
    expect(seen[0]).toBe(
      `${alice.address}|${(await import("../src/agent.js")).reviveH160(alice.address)}`,
    );
    const blocked = await (await ask({ question: "Prepare a repayment for loan 1" })).json();
    expect(blocked.answer.blocked).toMatch(/explicit-approval/);
    expect((await ask({ question: "hi there", mode: "bounded-automation" })).status).toBe(422);
    server.close();
    expect(
      (await post("/v1/agent/ask", { question: "hello" }, { authorization: `Bearer ${token}` }))
        .status,
    ).toBe(503);
  });
});

describe("agent memory and news routes", () => {
  it("per-user preferences: only the signed-in user writes; agent reads; strict validation; forget", async () => {
    const { AgentMemory, InMemoryMemoryStore } = await import("@seam/agent");
    const { newsFromEnv } = await import("../src/agent.js");
    const memory = new AgentMemory(new InMemoryMemoryStore());
    const { server } = createApi({
      domain: "app.seam.test",
      origin: ORIGIN,
      chainId: CHAIN,
      sessionSecret: "s".repeat(40),
      rateLimit: { perMinute: 1000 },
      agent: { dataFor: () => ({}), memory },
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const b = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const [ta, tb] = [await signIn(alice), await signIn(bob)];
    const call = (
      path: string,
      t: string | null,
      body?: unknown,
      extra: Record<string, string> = {},
    ) =>
      fetch(`${b}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          ...(t ? { authorization: `Bearer ${t}` } : {}),
          ...extra,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    expect((await call("/v1/agent/memory", null)).status).toBe(401);
    const set = await call("/v1/agent/memory", ta, { riskTolerance: "low", watchlist: ["DUCAT"] });
    expect(set.status).toBe(200);
    expect((await set.json()).preferences).toEqual({ riskTolerance: "low", watchlist: ["DUCAT"] });
    expect((await (await call("/v1/agent/memory", tb)).json()).preferences).toEqual({});
    expect((await call("/v1/agent/memory", ta, { mode: "bounded-automation" })).status).toBe(422);
    expect((await call("/v1/agent/memory", ta, { note: "x".repeat(300) })).status).toBe(422);
    const ask = await (
      await call("/v1/agent/ask", ta, { question: "what do you remember about me" })
    ).json();
    expect(ask.answer.lines).toEqual(["Risk tolerance: low.", "Watchlist: DUCAT."]);
    const f1 = await (await call("/v1/agent/memory/forget", ta, { keys: ["watchlist"] })).json();
    expect(f1.preferences).toEqual({ riskTolerance: "low" });
    expect((await (await call("/v1/agent/memory/forget", ta, {})).json()).preferences).toEqual({});
    // cookie-authenticated cross-site writes are refused
    expect(
      (
        await fetch(`${b}/v1/agent/memory`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://evil.test",
            cookie: "seam_session=x",
          },
          body: "{}",
        })
      ).status,
    ).toBe(403);
    server.close();
    // news: fail closed without a key, refuse unknown providers
    expect(newsFromEnv({})).toBeUndefined();
    expect(() => newsFromEnv({ SEAM_NEWS_PROVIDER: "cryptopanic" })).toThrow(
      /needs SEAM_NEWS_API_KEY/,
    );
    expect(() => newsFromEnv({ SEAM_NEWS_PROVIDER: "rss" })).toThrow(/unknown/);
    expect(newsFromEnv({ SEAM_NEWS_PROVIDER: "cryptopanic", SEAM_NEWS_API_KEY: "k" })?.id).toBe(
      "cryptopanic",
    );
  });
});

describe("agent portfolio mapping", () => {
  it("values in WAD tPOT, labels reserved and LP legs, keeps unpriced as null, symbols only from the trusted map", async () => {
    const { portfolioSnapshotFromV3 } = await import("../src/agent.js");
    const W = 10n ** 18n;
    const s = portfolioSnapshotFromV3(
      {
        priceSource: "fixture",
        holdings: [
          {
            id: "native:free",
            assetId: "x/native:0",
            amount: 2n * 10n ** 14n,
            decimals: 14,
            price: { priceWad: W },
          },
          {
            id: "native:reserved",
            assetId: "x/native:0",
            amount: 10n ** 14n,
            decimals: 14,
            price: { priceWad: W },
          },
          {
            id: "asset:8801000",
            assetId: "x/asset:8801000",
            amount: 10n ** 10n,
            decimals: 10,
            price: { priceWad: W / 1000n },
          },
          {
            id: "lp:11:asset:8801000",
            kind: "lp",
            assetId: "x/asset:8801000",
            amount: 5n,
            decimals: 0,
            price: null,
          },
          { id: "asset:42", assetId: "x/asset:42", amount: 1n, decimals: 0, price: null },
        ],
      },
      { "8801000": "DUCAT" },
      1,
    );
    expect(s.holdings.map((h) => h.symbol)).toEqual([
      "tPOT",
      "tPOT reserved",
      "DUCAT",
      "DUCAT in LP",
      "ASSET42",
    ]);
    expect(s.holdings.map((h) => h.value)).toEqual([2n * W, W, W / 1000n, null, null]);
  });
});
