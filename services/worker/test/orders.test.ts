import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Order, PipelineRun } from "@seam/intents";
import type { SeamEvent } from "@seam/notifications";
import { OrderKeeper } from "../src/index.js";

const W = 10n ** 18n;
let dir: string;
let now = 1000;
let price = 3n * W;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seam-orders-"));
  now = 1000;
  price = 3n * W;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const order = (over: Partial<Order> = {}): Order =>
  ({
    id: "o1",
    owner: "u",
    base: "asset:1",
    quote: "native",
    execution: "keeper",
    createdAt: 900,
    expiresAt: 5000,
    maxSlippageBps: 100,
    kind: "limit",
    side: "buy",
    limitPriceWad: 2n * W,
    amountIn: 100n,
    ...over,
  }) as Order;

function keeper(
  result: Partial<PipelineRun> = { state: "SUCCEEDED", submission: { txHashes: ["0xt"] } },
) {
  const runs: string[] = [];
  const events: SeamEvent[] = [];
  const k = new OrderKeeper({
    path: join(dir, "orders.json"),
    now: () => now,
    observe: async () => ({ priceWad: price, observedAt: now, source: "test" }),
    execute: async (_o, _d, runId) => {
      runs.push(runId);
      return { runId, problems: [], events: [], ...result } as PipelineRun;
    },
    notify: (e) => events.push(e),
  });
  return { k, runs, events };
}

describe("OrderKeeper", () => {
  it("waits, then fills a limit order once and persists state across restarts", async () => {
    const { k, runs, events } = keeper();
    k.place(order());
    expect((await k.checkAll())[0]).toMatchObject({ decision: "wait" });
    price = 2n * W;
    expect((await k.checkAll())[0]).toMatchObject({
      decision: "execute",
      runState: "SUCCEEDED",
      txHashes: ["0xt"],
    });
    expect(await k.checkAll()).toEqual([]);
    expect(runs).toEqual(["order:o1:0"]);
    expect(events.map((e) => e.title)).toEqual(["Order filled"]);
    const again = keeper().k;
    expect(again.get("o1")?.state).toMatchObject({ status: "filled", runs: 1, filledIn: 100n });
    expect(again.get("o1")?.order).toMatchObject({ limitPriceWad: 2n * W });
  });

  it("alert orders notify without executing", async () => {
    const { k, runs, events } = keeper();
    k.place(order({ execution: "alert", side: "sell", limitPriceWad: W } as Partial<Order>));
    expect((await k.checkAll())[0].decision).toBe("alert");
    expect(runs).toEqual([]);
    expect(events[0].detail).toMatch(/not an executed order/);
    expect(k.get("o1")?.state.status).toBe("triggered");
  });

  it("keeps an order open when nothing reached the chain, flags submitted-but-unverified fills", async () => {
    price = W;
    const blocked = keeper({ state: "FAILED", problems: ["planning failed: output below floor"] });
    blocked.k.place(order());
    await blocked.k.checkAll();
    expect(blocked.k.get("o1")?.state.status).toBe("open");
    rmSync(join(dir, "orders.json"));
    const unverified = keeper({ state: "UNVERIFIED", submission: { txHashes: ["0xu"] } });
    unverified.k.place(order());
    await unverified.k.checkAll();
    expect(unverified.k.get("o1")?.state.status).toBe("failed");
    expect(unverified.events[0].severity).toBe("warning");
  });

  it("rejects invalid or duplicate orders, cancels and expires", async () => {
    const { k } = keeper();
    expect(() => k.place(order({ expiresAt: 100 }))).toThrow(/invalid order/);
    k.place(order());
    expect(() => k.place(order())).toThrow(/exists/);
    expect(k.cancel("o1")).toBe(true);
    expect(k.cancel("o1")).toBe(false);
    k.place(order({ id: "o2" }));
    now = 6000;
    expect((await k.checkAll())[0]).toMatchObject({ orderId: "o2", decision: "expire" });
    expect(k.get("o2")?.state.status).toBe("expired");
  });
});
