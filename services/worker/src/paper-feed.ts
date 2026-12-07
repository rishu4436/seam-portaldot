/**
 * Paper-trading price feed. Samples a live price on a schedule, aggregates samples into OHLC bars aligned to
 * `barSeconds`, and pushes each completed bar to every paper session that subscribes to this feed.
 *
 * Safety:
 * - The feed only ever moves forward. The last emitted bar time is persisted, so a restart never re-emits or
 *   backfills.
 * - A sample whose price jumps more than `maxJumpBps` from the last accepted price is held. It is accepted only if
 *   the next sample confirms it (within the same band), so a single manipulated read cannot move paper results.
 * - Failed or refused samples are counted and reported, never replaced with a guess. Intervals with no accepted
 *   sample produce no bar (a gap), never a synthetic one.
 */
import { JsonDocument, type DocLike } from "./file-store.js";

export interface PriceSample {
  t: number;
  price: number;
  source: string;
  block?: number;
}
export interface Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}
/** What the feed needs from the marketplace (structural, so the worker does not depend on it). */
export interface PaperSink {
  paperSessionsForFeed(feed: string): { id: string }[];
  paperBar(feed: string, sessionId: string, bar: Bar): unknown;
}
export interface PaperFeedOptions {
  feed: string;
  barSeconds: number;
  /** File path for the default file-backed state; ignored when `doc` is given. */
  path?: string;
  /** State document (e.g. a Postgres PgDocument). */
  doc?: DocLike<FeedState>;
  sample: () => Promise<PriceSample>;
  sink: PaperSink;
  maxJumpBps?: number;
  now?: () => number;
}
export interface FeedState {
  open: Bar | null;
  lastPrice: number | null;
  held: PriceSample | null;
  lastEmittedT: number | null;
  stats: {
    samples: number;
    accepted: number;
    held: number;
    rejected: number;
    failed: number;
    bars: number;
    deliveries: number;
    deliveryErrors: number;
  };
  recentBars: Bar[];
}
export interface TickResult {
  accepted: boolean;
  reason?: string;
  emitted: Bar[];
  delivered: number;
  deliveryErrors: { session: string; error: string }[];
}

export const initialFeedState = (): FeedState => ({
  open: null,
  lastPrice: null,
  held: null,
  lastEmittedT: null,
  stats: {
    samples: 0,
    accepted: 0,
    held: 0,
    rejected: 0,
    failed: 0,
    bars: 0,
    deliveries: 0,
    deliveryErrors: 0,
  },
  recentBars: [],
});

const bucket = (t: number, s: number) => Math.floor(t / s) * s;

export class PaperFeed {
  private readonly doc: DocLike<FeedState>;
  constructor(private readonly o: PaperFeedOptions) {
    if (!(o.barSeconds >= 60)) throw new Error("barSeconds must be at least 60");
    if (!o.doc && !o.path) throw new Error("PaperFeed needs a path or a doc");
    this.doc = o.doc ?? new JsonDocument<FeedState>(o.path!, initialFeedState);
  }
  state(): Readonly<FeedState> {
    return this.doc.get();
  }

  /** Close the open bar if its interval has ended (called on every tick, also when sampling fails). */
  private closeDue(now: number, out: Bar[]) {
    this.doc.update((s) => {
      if (s.open && now >= s.open.t + this.o.barSeconds) {
        if (s.lastEmittedT === null || s.open.t > s.lastEmittedT) {
          out.push(s.open);
          s.lastEmittedT = s.open.t;
          s.stats.bars += 1;
          s.recentBars = [...s.recentBars, s.open].slice(-500);
        }
        s.open = null;
      }
    });
  }

  async tick(): Promise<TickResult> {
    const now = this.o.now?.() ?? Math.floor(Date.now() / 1000);
    const emitted: Bar[] = [];
    this.closeDue(now, emitted);
    let accepted = false;
    let reason: string | undefined;
    let sample: PriceSample | null = null;
    try {
      sample = await this.o.sample();
    } catch (e) {
      reason = `sample failed: ${(e as Error).message}`.slice(0, 200);
      this.doc.update((s) => void (s.stats.failed += 1));
    }
    if (sample) {
      const smp = sample;
      reason = this.doc.update((s) => {
        s.stats.samples += 1;
        if (!Number.isFinite(smp.price) || smp.price <= 0) {
          s.stats.rejected += 1;
          return "non-positive or non-finite price";
        }
        if (Math.abs(smp.t - now) > this.o.barSeconds) {
          s.stats.rejected += 1;
          return "sample time is outside the current bar window";
        }
        const t0 = bucket(smp.t, this.o.barSeconds);
        if (s.lastEmittedT !== null && t0 <= s.lastEmittedT) {
          s.stats.rejected += 1;
          return "sample belongs to an already emitted bar";
        }
        const band = (this.o.maxJumpBps ?? 1500) / 10_000;
        const jump = (a: number, b: number) => Math.abs(a / b - 1) > band;
        if (s.lastPrice !== null && jump(smp.price, s.lastPrice)) {
          if (!s.held || jump(smp.price, s.held.price)) {
            s.held = smp;
            s.stats.held += 1;
            return `held: ${(Math.abs(smp.price / s.lastPrice - 1) * 100).toFixed(1)}% jump needs a confirming sample`;
          }
        }
        s.held = null;
        s.lastPrice = smp.price;
        s.stats.accepted += 1;
        if (s.open && s.open.t !== t0) {
          // A sample for a later bucket arrived before the tick closed the old one.
          if (s.lastEmittedT === null || s.open.t > s.lastEmittedT) {
            emitted.push(s.open);
            s.lastEmittedT = s.open.t;
            s.stats.bars += 1;
            s.recentBars = [...s.recentBars, s.open].slice(-500);
          }
          s.open = null;
        }
        if (!s.open) s.open = { t: t0, o: smp.price, h: smp.price, l: smp.price, c: smp.price };
        else {
          s.open.h = Math.max(s.open.h, smp.price);
          s.open.l = Math.min(s.open.l, smp.price);
          s.open.c = smp.price;
        }
        return undefined;
      });
      accepted = reason === undefined;
    }
    let delivered = 0;
    const deliveryErrors: TickResult["deliveryErrors"] = [];
    for (const bar of emitted)
      for (const ses of this.o.sink.paperSessionsForFeed(this.o.feed)) {
        try {
          this.o.sink.paperBar(this.o.feed, ses.id, bar);
          delivered += 1;
        } catch (e) {
          // e.g. a session that started after this bar opened refuses it (no backfill); that is expected.
          deliveryErrors.push({ session: ses.id, error: (e as Error).message.slice(0, 200) });
        }
      }
    if (delivered || deliveryErrors.length)
      this.doc.update((s) => {
        s.stats.deliveries += delivered;
        s.stats.deliveryErrors += deliveryErrors.length;
      });
    return { accepted, reason, emitted, delivered, deliveryErrors };
  }
}
