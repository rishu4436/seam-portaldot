import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady } from "@polkadot/util-crypto";
import { stringToU8a, u8aToHex } from "@polkadot/util";
import { AgentMemory } from "@seam/agent";
import {
  PgIdentityStore,
  PgIntentStore,
  PgMemoryStore,
  freshTestDb,
  testDatabaseUrl,
  type Db,
} from "@seam/db";
import { createApi, type ApiOptions } from "../src/index.js";

const url = testDatabaseUrl();
const d = url ? describe : describe.skip;
const ORIGIN = "https://app.seam.test";
const CHAIN = "polkadot:d4f9acbcf7f52388d8b095abe3c198d1";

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

d("API on PostgreSQL: state survives a restart and is shared between instances", () => {
  let db: Db & { schema: string };
  let alice: ReturnType<Keyring["addFromUri"]>;
  const servers: { close: () => void }[] = [];

  async function boot(): Promise<string> {
    const { server } = createApi({
      domain: "app.seam.test",
      origin: ORIGIN,
      chainId: CHAIN,
      sessionSecret: "p".repeat(40),
      rateLimit: { perMinute: 1000 },
      identity: new PgIdentityStore(db),
      intents: new PgIntentStore(db) as unknown as ApiOptions["intents"],
      agent: {
        memory: new AgentMemory(new PgMemoryStore(db) as never),
        dataFor: () => ({}),
      } as never,
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    servers.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  const post = (base: string, path: string, body: unknown, token?: string) =>
    fetch(base + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
  const get = (base: string, path: string, token: string) =>
    fetch(base + path, { headers: { authorization: `Bearer ${token}`, origin: ORIGIN } });

  beforeAll(async () => {
    await cryptoWaitReady();
    alice = new Keyring({ type: "sr25519", ss58Format: 42 }).addFromUri("//SeamPgAlice");
    db = await freshTestDb(url!, "api");
  });
  afterAll(async () => {
    for (const s of servers) s.close();
    await db?.close();
  });

  it("nonce issued by one instance is consumed by another exactly once; sessions and intents persist; logout revokes everywhere", async () => {
    const a = await boot();
    const b = await boot();
    const c = await (await post(a, "/v1/auth/challenge", { address: alice.address })).json();
    const signature = u8aToHex(alice.sign(stringToU8a(c.message)));
    const v = await post(b, "/v1/auth/verify", { message: c.message, signature });
    expect(v.status).toBe(200);
    const token = (await v.json()).token as string;
    // replay on the first instance: refused (the nonce lives in Postgres, not in one process)
    const replay = await post(a, "/v1/auth/verify", { message: c.message, signature });
    expect(replay.status).toBe(401);
    expect((await replay.json()).error).toBe("nonce-reused");
    expect((await get(a, "/v1/me", token)).status).toBe(200);
    const row = await db.query("SELECT user_id, scope FROM seam_sessions");
    expect(row.rows).toEqual([{ user_id: alice.address, scope: "signed-in" }]);

    const intent = intentFor(alice.address);
    const created = await post(a, "/v1/intents", intent, token);
    const createdBody = await created.json();
    expect(created.status, JSON.stringify(createdBody)).toBe(201);
    // "restart": a brand-new instance on the same database sees the intent
    const c2 = await boot();
    const list = await (await get(c2, "/v1/intents", token)).json();
    expect(list.intents.map((i: { id: string }) => i.id)).toEqual([createdBody.id]);

    const lo = await post(c2, "/v1/auth/logout", {}, token);
    expect(lo.status).toBe(200);
    expect((await get(a, "/v1/me", token)).status).toBe(401);
    expect((await get(b, "/v1/intents", token)).status).toBe(401);
  });
});
