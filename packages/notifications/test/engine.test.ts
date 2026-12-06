import { describe, expect, it } from "vitest";
import {
  InAppTransport,
  MemoryEngineStore,
  NotificationEngine,
  TelegramTransport,
  type Preferences,
  type Rule,
  type SeamEvent,
  type Transport,
} from "../src/index.js";

const prefs: Preferences = { userId: "u1", detailedPreviews: false, criticalBypassesQuiet: true };
const rule: Rule = {
  id: "r1",
  userId: "u1",
  type: "liquidation-risk",
  threshold: { op: "lt", value: 1.2 },
  minSeverity: "warning",
  channels: ["in-app", "telegram"],
  cooldownMs: 3_600_000,
  enabled: true,
};
const ev = (over: Partial<SeamEvent> = {}): SeamEvent => ({
  id: "e1",
  userId: "u1",
  type: "liquidation-risk",
  severity: "warning",
  subject: "loan-1",
  value: 1.1,
  title: "Health factor 1.10",
  detail: "Loan loan-1: 2,000 USDT debt, HF 1.10",
  occurredAt: 0,
  ...over,
});

function setup(
  tg: Transport = { channel: "telegram", configured: true, send: async () => undefined },
) {
  const store = new MemoryEngineStore();
  const inApp = new InAppTransport();
  const engine = new NotificationEngine({
    store,
    transports: [inApp, tg],
    baseRetryMs: 1000,
    maxAttempts: 3,
  });
  return { store, inApp, engine };
}

describe("NotificationEngine", () => {
  it("fires on threshold, hides details outside the app and respects cooldown", async () => {
    const { store, inApp, engine } = setup();
    expect(engine.ingest(ev({ value: 1.5 }), [rule], prefs, 0)).toEqual([]);
    expect(engine.ingest(ev(), [rule], prefs, 0)).toHaveLength(2);
    const tg = store.outbox().find((i) => i.channel === "telegram")!;
    expect(tg.body).toBe("Open SEAM to view details.");
    expect(store.outbox().find((i) => i.channel === "in-app")!.body).toContain("2,000 USDT");
    expect(engine.ingest(ev({ id: "e2" }), [rule], prefs, 60_000)).toEqual([]); // cooldown
    expect(engine.ingest(ev({ id: "e3" }), [rule], prefs, 3_600_001)).toHaveLength(2);
    expect(engine.ingest(ev({ id: "e3" }), [rule], prefs, 9_999_999)).toEqual([]); // idempotent
    expect(await engine.flush(10_000_000)).toEqual({ sent: 4, failed: 0, retrying: 0 });
    expect(inApp.inbox.get("u1")).toHaveLength(2);
  });
  it("suppresses unconfigured channels and quiet hours except critical alerts", () => {
    const { store, engine } = setup({
      channel: "telegram",
      configured: false,
      send: async () => undefined,
    });
    engine.ingest(ev(), [rule], prefs, 0);
    expect(store.outbox().find((i) => i.channel === "telegram")).toMatchObject({
      status: "suppressed",
      lastError: "telegram is not configured",
    });
    const s2 = setup();
    const quiet = { ...prefs, quietHours: { startHour: 22, endHour: 7, tzOffsetMinutes: 330 } };
    const at = Date.UTC(2026, 11, 6, 18, 0); // 23:30 IST
    s2.engine.ingest(ev(), [rule], quiet, at);
    expect(s2.store.outbox().find((i) => i.channel === "telegram")!.lastError).toBe("quiet hours");
    s2.engine.ingest(ev({ id: "c", severity: "critical" }), [{ ...rule, id: "r2" }], quiet, at);
    expect(
      s2.store.outbox().find((i) => i.eventId === "c" && i.channel === "telegram")!.status,
    ).toBe("pending");
  });
  it("retries with backoff and gives up after max attempts", async () => {
    let calls = 0;
    const { store, engine } = setup({
      channel: "telegram",
      configured: true,
      send: async () => {
        calls += 1;
        throw new Error("503");
      },
    });
    engine.ingest(ev(), [{ ...rule, channels: ["telegram"] }], prefs, 0);
    expect((await engine.flush(0)).retrying).toBe(1);
    expect((await engine.flush(500)).retrying).toBe(0); // not due yet
    await engine.flush(1000);
    expect((await engine.flush(10_000)).failed).toBe(1);
    expect(calls).toBe(3);
    expect(store.outbox()[0]).toMatchObject({ status: "failed", attempts: 3 });
  });
  it("ignores other users' and disabled rules and severity below the minimum", () => {
    const { engine } = setup();
    expect(
      engine.ingest(
        ev(),
        [
          { ...rule, userId: "u2" },
          { ...rule, id: "x", enabled: false },
        ],
        prefs,
        0,
      ),
    ).toEqual([]);
    expect(engine.ingest(ev({ severity: "info" }), [rule], prefs, 0)).toEqual([]);
  });
  it("telegram transport posts without leaking the token into errors", async () => {
    const urls: string[] = [];
    const t = new TelegramTransport(
      "TOKEN",
      (u) => (u === "u1" ? "42" : undefined),
      async (url) => {
        urls.push(url);
        return { ok: false, status: 401 };
      },
    );
    await expect(
      t.send({
        key: "k",
        userId: "u1",
        channel: "telegram",
        eventId: "e",
        ruleId: "r",
        title: "t",
        body: "b",
        status: "pending",
        attempts: 0,
        nextAttemptAt: 0,
      }),
    ).rejects.toThrow("telegram returned 401");
    expect(urls[0]).toContain("/sendMessage");
    await expect(
      t.send({
        key: "k",
        userId: "u9",
        channel: "telegram",
        eventId: "e",
        ruleId: "r",
        title: "t",
        body: "b",
        status: "pending",
        attempts: 0,
        nextAttemptAt: 0,
      }),
    ).rejects.toThrow(/not linked/);
    expect(
      new TelegramTransport(
        undefined,
        () => undefined,
        async () => ({ ok: true, status: 200 }),
      ).configured,
    ).toBe(false);
  });
});
