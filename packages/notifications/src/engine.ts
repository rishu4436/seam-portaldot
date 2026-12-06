/**
 * Notification engine: user rules with thresholds, per-channel preferences, deduplication,
 * cooldowns, private previews by default, and a durable outbox with retries and idempotent
 * delivery. Channel transports are injected; missing credentials disable a channel explicitly.
 */

export type EventType =
  | "price"
  | "order-fill"
  | "tx-failed"
  | "strategy"
  | "liquidation-risk"
  | "collateral-decline"
  | "depeg"
  | "rate-change"
  | "refinance"
  | "outage"
  | "bridge"
  | "security"
  | "permission-expiry";

export type Channel = "in-app" | "web-push" | "email" | "telegram" | "sms";
export type Severity = "info" | "warning" | "critical";

export interface SeamEvent {
  id: string;
  userId: string;
  type: EventType;
  severity: Severity;
  /** Subject the event is about, e.g. a loan id or asset key; used for dedup. */
  subject: string;
  /** Metric value for threshold rules. */
  value?: number;
  title: string;
  /** Full detail, may include amounts; only shown in-app unless the user opts in. */
  detail: string;
  occurredAt: number;
}

export interface Rule {
  id: string;
  userId: string;
  type: EventType;
  subject?: string;
  /** Fire only when value crosses this threshold in the given direction. */
  threshold?: { op: "lt" | "gt"; value: number };
  minSeverity: Severity;
  channels: Channel[];
  cooldownMs: number;
  enabled: boolean;
}

export interface Preferences {
  userId: string;
  /** Show amounts and positions in push/email/telegram previews. Off by default. */
  detailedPreviews: boolean;
  quietHours?: { startHour: number; endHour: number; tzOffsetMinutes: number };
  /** Critical alerts ignore quiet hours. */
  criticalBypassesQuiet: boolean;
}

export interface OutboxItem {
  key: string;
  userId: string;
  channel: Channel;
  eventId: string;
  ruleId: string;
  title: string;
  body: string;
  status: "pending" | "sent" | "failed" | "suppressed";
  attempts: number;
  nextAttemptAt: number;
  lastError?: string;
}

export interface Transport {
  channel: Channel;
  configured: boolean;
  send(item: OutboxItem): Promise<void>;
}

const SEVERITY_RANK: Record<Severity, number> = { info: 0, warning: 1, critical: 2 };

function inQuietHours(p: Preferences, at: number): boolean {
  if (!p.quietHours) return false;
  const local = new Date(at + p.quietHours.tzOffsetMinutes * 60_000).getUTCHours();
  const { startHour: s, endHour: e } = p.quietHours;
  return s <= e ? local >= s && local < e : local >= s || local < e;
}

export interface EngineStore {
  lastFired(ruleId: string, subject: string): number | undefined;
  setLastFired(ruleId: string, subject: string, at: number): void;
  outbox(): OutboxItem[];
  put(item: OutboxItem): void;
  has(key: string): boolean;
}

export class MemoryEngineStore implements EngineStore {
  private fired = new Map<string, number>();
  private items = new Map<string, OutboxItem>();
  lastFired(r: string, s: string) {
    return this.fired.get(`${r}|${s}`);
  }
  setLastFired(r: string, s: string, at: number) {
    this.fired.set(`${r}|${s}`, at);
  }
  outbox() {
    return [...this.items.values()];
  }
  put(i: OutboxItem) {
    this.items.set(i.key, { ...i });
  }
  has(k: string) {
    return this.items.has(k);
  }
}

export interface EngineOptions {
  store: EngineStore;
  transports: Transport[];
  maxAttempts?: number;
  baseRetryMs?: number;
}

export class NotificationEngine {
  constructor(private readonly o: EngineOptions) {}

  /** Evaluate rules for an event and enqueue deliveries. Returns the keys enqueued. */
  ingest(event: SeamEvent, rules: Rule[], prefs: Preferences, now: number): string[] {
    const enqueued: string[] = [];
    for (const rule of rules) {
      if (!rule.enabled || rule.userId !== event.userId || rule.type !== event.type) continue;
      if (rule.subject && rule.subject !== event.subject) continue;
      if (SEVERITY_RANK[event.severity] < SEVERITY_RANK[rule.minSeverity]) continue;
      if (rule.threshold) {
        if (event.value === undefined) continue;
        const hit =
          rule.threshold.op === "lt"
            ? event.value < rule.threshold.value
            : event.value > rule.threshold.value;
        if (!hit) continue;
      }
      const last = this.o.store.lastFired(rule.id, event.subject);
      if (last !== undefined && now - last < rule.cooldownMs) continue;
      const quiet =
        inQuietHours(prefs, now) && !(event.severity === "critical" && prefs.criticalBypassesQuiet);
      let any = false;
      for (const channel of rule.channels) {
        const key = `${event.id}|${rule.id}|${channel}`;
        if (this.o.store.has(key)) continue; // idempotent re-ingest
        const transport = this.o.transports.find((t) => t.channel === channel);
        const privateChannel = channel === "in-app";
        const body =
          privateChannel || prefs.detailedPreviews ? event.detail : "Open SEAM to view details.";
        let status: OutboxItem["status"] = "pending";
        let lastError: string | undefined;
        if (!transport || !transport.configured) {
          status = "suppressed";
          lastError = `${channel} is not configured`;
        } else if (quiet && channel !== "in-app") {
          status = "suppressed";
          lastError = "quiet hours";
        }
        this.o.store.put({
          key,
          userId: event.userId,
          channel,
          eventId: event.id,
          ruleId: rule.id,
          title: event.title,
          body,
          status,
          attempts: 0,
          nextAttemptAt: now,
          lastError,
        });
        enqueued.push(key);
        any = true;
      }
      if (any) this.o.store.setLastFired(rule.id, event.subject, now);
    }
    return enqueued;
  }

  /** Deliver due items; safe to call concurrently from a single worker loop. */
  async flush(now: number): Promise<{ sent: number; failed: number; retrying: number }> {
    const max = this.o.maxAttempts ?? 5;
    const base = this.o.baseRetryMs ?? 30_000;
    let sent = 0;
    let failed = 0;
    let retrying = 0;
    for (const item of this.o.store.outbox()) {
      if (item.status !== "pending" || item.nextAttemptAt > now) continue;
      const transport = this.o.transports.find((t) => t.channel === item.channel)!;
      try {
        await transport.send(item);
        this.o.store.put({
          ...item,
          status: "sent",
          attempts: item.attempts + 1,
          lastError: undefined,
        });
        sent += 1;
      } catch (e) {
        const attempts = item.attempts + 1;
        const done = attempts >= max;
        this.o.store.put({
          ...item,
          attempts,
          status: done ? "failed" : "pending",
          nextAttemptAt: now + base * 2 ** (attempts - 1),
          lastError: (e as Error).message,
        });
        if (done) failed += 1;
        else retrying += 1;
      }
    }
    return { sent, failed, retrying };
  }
}

/** In-app inbox transport; always configured. */
export class InAppTransport implements Transport {
  readonly channel = "in-app" as const;
  readonly configured = true;
  readonly inbox = new Map<string, OutboxItem[]>();
  async send(item: OutboxItem) {
    this.inbox.set(item.userId, [...(this.inbox.get(item.userId) ?? []), item]);
  }
}

/**
 * Telegram Bot API transport. Needs SEAM_TELEGRAM_BOT_TOKEN and a per-user chat id obtained after
 * the user starts the bot. Unconfigured without a token.
 */
export class TelegramTransport implements Transport {
  readonly channel = "telegram" as const;
  constructor(
    private readonly token: string | undefined,
    private readonly chatIdFor: (userId: string) => string | undefined,
    private readonly fetchImpl: (
      url: string,
      init: { method: string; headers: Record<string, string>; body: string },
    ) => Promise<{ ok: boolean; status: number }>,
  ) {}
  get configured() {
    return !!this.token;
  }
  async send(item: OutboxItem) {
    const chat = this.chatIdFor(item.userId);
    if (!chat) throw new Error("user has not linked Telegram");
    const r = await this.fetchImpl(`https://api.telegram.org/bot${this.token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: chat,
        text: `${item.title}\n${item.body}`,
        disable_web_page_preview: true,
      }),
    });
    if (!r.ok) throw new Error(`telegram returned ${r.status}`);
  }
}
