import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { StrategyMarketplace } from "@seam/strategies";
import { PaperFeed, type PriceSample } from "../src/index.js";

const FEED = "v3-dex:8801000:1m";
const T0 = 1_800_000_000; // multiple of 60

function setup() {
  const clock = { t: T0 - 120 };
  const m = new StrategyMarketplace({
    validation: {
      supportedProtocols: ["portaldot-native-dex"],
      maxSpendCeiling: 10n ** 24n,
      minCooldownSeconds: 60,
    },
    now: () => clock.t,
    paperFeeds: [FEED],
  });
  m.create("alice", {
    id: "dca-paper",
    title: "DCA paper",
    description: "buys every bar",
    objective: "accumulate",
    graph: {
      id: "x",
      version: 1,
      nodes: [
        { id: "t", type: "trigger", kind: "interval", params: { everySeconds: 60 } },
        {
          id: "p",
          type: "protection",
          config: {
            maxSpend: "1000000000000000",
            maxLossBps: 1000,
            maxSlippageBps: 50,
            dailyLimit: 96,
            cooldownSeconds: 60,
            manualApproval: true,
          },
        },
        {
          id: "a",
          type: "action",
          kind: "buy",
          protocol: "portaldot-native-dex",
          params: { quoteAmount: "100000000000000" },
        },
      ],
      edges: [
        { from: "t", to: "p" },
        { from: "p", to: "a" },
      ],
    },
  });
  m.publish("alice", "dca-paper", 1, "public");
  const s = m.startPaper("bob", "dca-paper", 1, FEED, 14, {
    initialQuote: 100,
    feeBps: 30,
    slippageBps: 10,
  });
  const queue: (PriceSample | Error)[] = [];
  const path = join(mkdtempSync(join(tmpdir(), "seam-feed-")), "feed.json");
  const mk = () =>
    new PaperFeed({
      feed: FEED,
      barSeconds: 60,
      path,
      now: () => clock.t,
      sink: m,
      sample: async () => {
        const x = queue.shift();
        if (!x) throw new Error("no sample");
        if (x instanceof Error) throw x;
        return x;
      },
    });
  return { clock, m, s, queue, mk };
}

describe("paper feed", () => {
  it("builds OHLC bars, delivers each completed bar once and survives restarts", async () => {
    const { clock, m, s, queue, mk } = setup();
    let f = mk();
    const at = async (t: number, price: number) => {
      clock.t = t;
      queue.push({ t, price, source: "test" });
      return f.tick();
    };
    await at(T0 + 5, 1.0);
    await at(T0 + 20, 1.1);
    await at(T0 + 40, 0.95);
    const r = await at(T0 + 61, 1.05); // closes bar T0
    expect(r.emitted).toEqual([{ t: T0, o: 1.0, h: 1.1, l: 0.95, c: 0.95 }]);
    expect(r.delivered).toBe(1);
    // restart: the open bar T0+60 and lastEmittedT survive; nothing is re-emitted
    f = mk();
    expect(f.state().lastEmittedT).toBe(T0);
    expect(f.state().open?.t).toBe(T0 + 60);
    const r2 = await at(T0 + 125, 1.02);
    expect(r2.emitted.map((b) => b.t)).toEqual([T0 + 60]);
    await at(T0 + 185, 1.03);
    const sess = m.paperSessions("bob", "dca-paper").find((x) => x.id === s.id)!;
    expect(sess.bars.map((b) => b.t)).toEqual([T0, T0 + 60, T0 + 120]);
    expect(sess.result?.label).toBe("paper");
    expect(f.state().stats).toMatchObject({ bars: 3, deliveries: 3, deliveryErrors: 0 });
  });

  it("holds a single-sample spike and accepts a confirmed move", async () => {
    const { clock, queue, mk } = setup();
    const f = mk();
    const at = async (t: number, price: number) => {
      clock.t = t;
      queue.push({ t, price, source: "test" });
      return f.tick();
    };
    await at(T0 + 1, 1.0);
    expect((await at(T0 + 10, 3.0)).reason).toMatch(/held: 200.0% jump/);
    expect((await at(T0 + 20, 1.01)).accepted).toBe(true); // spike never applied
    expect(f.state().open).toMatchObject({ h: 1.01, l: 1.0 });
    expect((await at(T0 + 30, 1.5)).accepted).toBe(false);
    expect((await at(T0 + 40, 1.52)).accepted).toBe(true); // confirmed
    expect(f.state().open?.c).toBe(1.52);
  });

  it("rejects bad samples, records failures, leaves gaps and never backfills", async () => {
    const { clock, m, queue, mk } = setup();
    const f = mk();
    clock.t = T0 + 1;
    queue.push(new Error("node 503"));
    expect((await f.tick()).reason).toMatch(/sample failed: node 503/);
    queue.push({ t: T0 + 1, price: 0, source: "x" });
    expect((await f.tick()).reason).toMatch(/non-positive/);
    queue.push({ t: T0 - 3600, price: 1, source: "x" });
    expect((await f.tick()).reason).toMatch(/outside the current bar window/);
    queue.push({ t: T0 + 2, price: 1, source: "x" });
    await f.tick();
    // nothing sampled for 5 minutes: one bar closes, no synthetic bars for the gap
    clock.t = T0 + 400;
    queue.push({ t: T0 + 400, price: 1.01, source: "x" });
    const r = await f.tick();
    expect(r.emitted.map((b) => b.t)).toEqual([T0]);
    expect(f.state().stats).toMatchObject({ failed: 1, rejected: 2 });
    // a session that starts mid-bar refuses that bar (no backfill) but receives later ones
    const late = m.startPaper("carol", "dca-paper", 1, FEED, 14, {
      initialQuote: 1,
      feeBps: 0,
      slippageBps: 0,
    });
    clock.t = T0 + 461;
    queue.push({ t: T0 + 461, price: 1.0, source: "x" });
    const r2 = await f.tick();
    expect(r2.deliveryErrors.find((e) => e.session === late.id)?.error).toMatch(
      /before it started/,
    );
    m.stopPaper("carol", late.id);
    clock.t = T0 + 521;
    queue.push({ t: T0 + 521, price: 1.0, source: "x" });
    const r3 = await f.tick();
    expect(r3.deliveryErrors.map((e) => e.session)).not.toContain(late.id);
    expect(m.paperSessionsForFeed(FEED).map((x) => x.id)).not.toContain(late.id);
  });

  it("refuses sub-minute bars", () => {
    expect(
      () =>
        new PaperFeed({
          feed: FEED,
          barSeconds: 10,
          path: "/tmp/x.json",
          sample: async () => ({ t: 0, price: 1, source: "" }),
          sink: { paperSessionsForFeed: () => [], paperBar: () => 0 },
        }),
    ).toThrow(/at least 60/);
  });
});
