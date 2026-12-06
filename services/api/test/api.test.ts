import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady } from "@polkadot/util-crypto";
import { stringToU8a, u8aToHex } from "@polkadot/util";
import type { MarketDataProvider } from "@seam/market-data";
import { createApi } from "../src/index.js";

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

async function signIn(pair: typeof alice): Promise<string> {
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
    expect((await r.json()).marketData).toBe("configured");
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
    server.close();
    expect((await fetch(`${base}/v1/portfolio/v3/${alice.address}`)).status).toBe(503);
  });
});
