/**
 * Order keeper: checks open advanced orders against fresh executable prices and runs triggered
 * fills through an injected executor (normally the Financial Engine). State is persisted, and the
 * engine run id is derived from the order id and run number, so a keeper that crashes mid-fill
 * hits the spend ledger's duplicate check on restart instead of filling twice.
 */
import {
  applyOutcome,
  evaluateOrder,
  newOrderState,
  validateOrder,
  type Decision,
  type Order,
  type OrderState,
  type PipelineRun,
  type PriceObservation,
} from "@seam/intents";
import type { SeamEvent } from "@seam/notifications";
import { JsonDocument, type DocLike } from "./file-store.js";

export type OrderBook = Record<string, { order: Order; state: OrderState }>;
type Raw = OrderBook;

/** Restore bigint fields of a stored order book (they are persisted as decimal strings). */
export function reviveOrderBook(raw: unknown): Raw {
  // bigint fields are stored as decimal strings; restore the known ones.
  const bigKeys = new Set([
    "limitPriceWad",
    "stopPriceWad",
    "targetPriceWad",
    "takeProfitPriceWad",
    "amountIn",
    "totalIn",
    "peakPriceWad",
    "filledIn",
  ]);
  const fix = (o: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(o))
      if (bigKeys.has(k) && typeof v === "string") o[k] = BigInt(v);
    return o;
  };
  const r = structuredClone(raw) as Raw;
  for (const e of Object.values(r)) {
    fix(e.order as unknown as Record<string, unknown>);
    fix(e.state as unknown as Record<string, unknown>);
  }
  return r;
}

export interface KeeperOptions {
  /** File path for the default file-backed state; ignored when `doc` is given. */
  path?: string;
  /** State document (e.g. a Postgres PgDocument). */
  doc?: DocLike<OrderBook>;
  observe: (order: Order) => Promise<PriceObservation>;
  execute: (
    order: Order,
    decision: Extract<Decision, { action: "execute" }>,
    runId: string,
  ) => Promise<PipelineRun>;
  notify?: (e: SeamEvent) => void;
  now?: () => number;
}

export interface CheckResult {
  orderId: string;
  decision: Decision["action"];
  reason?: string;
  runState?: PipelineRun["state"];
  txHashes?: string[];
}

export class OrderKeeper {
  private readonly doc: DocLike<Raw>;
  private readonly now: () => number;

  constructor(private readonly o: KeeperOptions) {
    if (!o.doc && !o.path) throw new Error("OrderKeeper needs a path or a doc");
    this.doc = o.doc ?? new JsonDocument<Raw>(o.path!, () => ({}), reviveOrderBook);
    this.now = o.now ?? (() => Math.floor(Date.now() / 1000));
  }

  place(order: Order): void {
    const problems = validateOrder(order);
    if (problems.length) throw new Error(`invalid order: ${problems.join("; ")}`);
    if (this.doc.get()[order.id]) throw new Error(`order ${order.id} exists`);
    this.doc.update((d) => {
      d[order.id] = { order, state: newOrderState() };
    });
  }

  cancel(id: string): boolean {
    const e = this.doc.get()[id];
    if (!e || e.state.status !== "open") return false;
    this.doc.update(() => {
      e.state.status = "cancelled";
      e.state.history.push({ at: this.now(), event: "cancelled by user" });
    });
    return true;
  }

  get(id: string): { order: Order; state: OrderState } | undefined {
    return this.doc.get()[id];
  }

  private event(order: Order, severity: SeamEvent["severity"], title: string, detail: string) {
    this.o.notify?.({
      id: `order:${order.id}:${this.now()}:${title}`,
      userId: order.owner,
      type: "order-fill",
      severity,
      subject: order.id,
      title,
      detail,
      occurredAt: this.now(),
    });
  }

  /** Check every open order once. Orders are processed one at a time. */
  async checkAll(): Promise<CheckResult[]> {
    const out: CheckResult[] = [];
    for (const [id, e] of Object.entries(this.doc.get())) {
      if (e.state.status !== "open") continue;
      const now = this.now();
      let obs: PriceObservation;
      try {
        obs = await this.o.observe(e.order);
      } catch (err) {
        out.push({
          orderId: id,
          decision: "wait",
          reason: `price unavailable: ${(err as Error).message}`,
        });
        continue;
      }
      const d = evaluateOrder(e.order, e.state, obs, now);
      const r: CheckResult = { orderId: id, decision: d.action };
      if (d.action === "wait") r.reason = d.reason;
      if (d.action === "expire")
        this.doc.update(() => {
          e.state.status = "expired";
          e.state.history.push({ at: now, event: "expired" });
        });
      if (d.action === "alert") {
        r.reason = d.reason;
        this.event(
          e.order,
          "info",
          "Price alert",
          `${e.order.kind} alert: ${d.reason}. This is an alert, not an executed order.`,
        );
        this.doc.update(() =>
          applyOutcome(e.order, e.state, { at: now, executed: false, event: `alert: ${d.reason}` }),
        );
      }
      if (d.action === "execute") {
        r.reason = d.reason;
        const runId = `order:${id}:${e.state.runs}`;
        this.doc.update(() =>
          e.state.history.push({ at: now, event: `triggered: ${d.reason} (${runId})` }),
        );
        const run = await this.o.execute(e.order, d, runId);
        r.runState = run.state;
        r.txHashes = run.submission?.txHashes;
        if (run.state === "SUCCEEDED") {
          this.doc.update(() =>
            applyOutcome(e.order, e.state, {
              at: now,
              executed: true,
              filledIn: d.amountIn,
              event: `filled ${run.submission?.txHashes.join(",")}`,
            }),
          );
          this.event(
            e.order,
            "info",
            "Order filled",
            `${e.order.kind} order ${id} filled and verified.`,
          );
        } else if (run.state === "UNVERIFIED" || run.submission) {
          this.doc.update(() =>
            applyOutcome(e.order, e.state, {
              at: now,
              executed: false,
              failed: true,
              event: `needs reconciliation: ${run.state}`,
            }),
          );
          this.event(e.order, "warning", "Order needs verification", `${id}: ${run.state}`);
        } else {
          // Nothing reached the chain (e.g. price moved past the floor): keep the order open.
          this.doc.update(() =>
            e.state.history.push({ at: now, event: `not filled: ${run.problems.join("; ")}` }),
          );
        }
      }
      out.push(r);
    }
    return out;
  }
}
