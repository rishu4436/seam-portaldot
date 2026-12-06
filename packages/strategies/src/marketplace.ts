/**
 * SEAM Strategy Marketplace. Strategies are versioned and immutable per version (each pinned by a digest of its
 * graph). Three track records are kept apart and never merged:
 *   - backtest: computed by SEAM itself from the graph and a registered dataset (creators cannot upload results);
 *   - paper:    forward-only, fed bars by a trusted feed after the session started (no backfill);
 *   - live:     only executions whose receipts an injected verifier confirms as finalized and successful.
 * Activation pins one version for one user with that user's own limits; a creator's later version never reaches an
 * existing activation automatically (no automatic copying), and there is no pooled management.
 */
import {
  backtest,
  digest,
  type BacktestConfig,
  type BacktestResult,
  type Bar,
  type StrategyGraph,
  type StrategyValidationContext,
} from "@seam/intents";
import { backtestability, interpretStrategy } from "./interpret.js";
import { reviewStrategy, type ReviewResult, type RiskLevel } from "./review.js";

export type Visibility = "private" | "unlisted" | "public";
export type ListingStatus = "draft" | "published" | "hidden" | "removed";

export interface Dataset {
  id: string;
  /** Where the bars came from (provider + pair + interval), shown next to every result. */
  source: string;
  quoteDecimals: number;
  barSeconds: number;
  bars: Bar[];
  digest: string;
}
export interface BacktestRecord {
  label: "backtest";
  version: number;
  graphDigest: string;
  datasetId: string;
  datasetDigest: string;
  source: string;
  period: { from: number; to: number; bars: number };
  config: BacktestConfig;
  result: BacktestResult;
  computedAt: number;
  computedBy: "seam";
}
export interface PaperSession {
  id: string;
  label: "paper";
  listingId: string;
  version: number;
  graphDigest: string;
  owner: string;
  startedAt: number;
  feed: string;
  quoteDecimals: number;
  config: BacktestConfig;
  bars: Bar[];
  stoppedAt?: number;
  result?: Omit<BacktestResult, "label"> & { label: "paper" };
}
export interface LiveExecution {
  label: "live";
  listingId: string;
  version: number;
  account: string;
  txHash: string;
  block: number;
  verifiedAt: number;
}
export interface Report {
  reporter: string;
  reason: string;
  at: number;
}
export interface ModerationEntry {
  moderator: string;
  action: "hide" | "restore" | "remove";
  note: string;
  at: number;
}
export interface StrategyVersion {
  version: number;
  graph: StrategyGraph;
  graphDigest: string;
  changelog: string;
  createdAt: number;
  review: ReviewResult;
}
export interface Listing {
  id: string;
  creator: string;
  title: string;
  description: string;
  objective: string;
  visibility: Visibility;
  status: ListingStatus;
  publishedVersion?: number;
  versions: StrategyVersion[];
  forkedFrom?: { id: string; version: number };
  costs: { seamExecutionFeeBps: number; creatorFee: "none" };
  backtests: BacktestRecord[];
  live: LiveExecution[];
  reports: Report[];
  moderation: ModerationEntry[];
  createdAt: number;
  updatedAt: number;
}
export interface Activation {
  id: string;
  listingId: string;
  version: number;
  graphDigest: string;
  owner: string;
  mode: "explicit-approval" | "bounded-automation";
  limits: {
    maxSpendTotal: string;
    maxSpendPerExecution: string;
    maxSlippageBps: number;
    maxExecutionsPerDay: number;
  };
  riskAcknowledged: RiskLevel;
  createdAt: number;
  expiresAt: number;
  revoked: boolean;
}

export class MarketplaceError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "MarketplaceError";
  }
}

export interface MarketplaceOptions {
  validation: StrategyValidationContext;
  now?: () => number; // seconds
  moderators?: string[];
  /** Distinct reporters that hide a public listing pending moderation. */
  reportThreshold?: number;
  /** Confirms a live execution: finalized, successful, by `account`, executing exactly `graphDigest`. */
  verifyExecution?: (e: {
    txHash: string;
    account: string;
    graphDigest: string;
  }) => Promise<{ ok: true; block: number } | { ok: false; reason: string }>;
  /** Names of feeds allowed to push paper-trading bars (a worker, never a user). */
  paperFeeds?: string[];
  seamExecutionFeeBps?: number;
}

const ID = /^[a-z0-9][-a-z0-9]{2,63}$/;
let seq = 0;
const newId = (p: string) => `${p}-${Date.now().toString(36)}-${(seq++).toString(36)}`;

export class StrategyMarketplace {
  private listings = new Map<string, Listing>();
  private datasets = new Map<string, Dataset>();
  private paper = new Map<string, PaperSession>();
  private activations = new Map<string, Activation>();
  private readonly now: () => number;
  constructor(private readonly o: MarketplaceOptions) {
    this.now = o.now ?? (() => Math.floor(Date.now() / 1000));
  }

  // ------------------------------------------------------------------ creation and versions
  create(
    creator: string,
    input: {
      id: string;
      title: string;
      description: string;
      objective: string;
      graph: StrategyGraph;
    },
  ): Listing {
    if (!ID.test(input.id))
      throw new MarketplaceError("bad-id", "id must be 3-64 lowercase letters, digits or dashes");
    if (this.listings.has(input.id))
      throw new MarketplaceError("exists", "a strategy with this id exists");
    const t = this.now();
    const l: Listing = {
      id: input.id,
      creator,
      title: input.title,
      description: input.description,
      objective: input.objective,
      visibility: "private",
      status: "draft",
      versions: [],
      costs: { seamExecutionFeeBps: this.o.seamExecutionFeeBps ?? 0, creatorFee: "none" },
      backtests: [],
      live: [],
      reports: [],
      moderation: [],
      createdAt: t,
      updatedAt: t,
    };
    this.listings.set(l.id, l);
    this.addVersion(creator, l.id, input.graph, "initial version");
    return l;
  }

  addVersion(user: string, id: string, graph: StrategyGraph, changelog: string): StrategyVersion {
    const l = this.owned(user, id);
    const version = l.versions.length + 1;
    const g = { ...graph, id: l.id, version };
    const v: StrategyVersion = {
      version,
      graph: structuredClone(g),
      graphDigest: digest("seam.strategy-graph/v1", g),
      changelog: changelog.slice(0, 500),
      createdAt: this.now(),
      review: reviewStrategy(g, l, this.o.validation),
    };
    l.versions.push(v);
    l.updatedAt = v.createdAt;
    return v;
  }

  /** Customize someone else's visible strategy: a private copy with lineage, reviewed again. */
  fork(user: string, sourceId: string, version: number, newIdValue: string): Listing {
    const src = this.visible(user, sourceId);
    const v = this.versionOf(src, version);
    const l = this.create(user, {
      id: newIdValue,
      title: `${src.title} (custom)`.slice(0, 80),
      description: src.description,
      objective: src.objective,
      graph: v.graph,
    });
    l.forkedFrom = { id: src.id, version };
    return l;
  }

  // ------------------------------------------------------------------ publication, visibility
  publish(
    user: string,
    id: string,
    version: number,
    visibility: Exclude<Visibility, "private">,
  ): Listing {
    const l = this.owned(user, id);
    if (l.status === "removed") throw new MarketplaceError("removed", "removed by moderation");
    if (l.status === "hidden") throw new MarketplaceError("hidden", "hidden pending moderation");
    const v = this.versionOf(l, version);
    if (!v.review.passed)
      throw new MarketplaceError(
        "review-failed",
        `cannot publish: ${v.review.findings
          .filter((f) => f.severity === "block")
          .map((f) => f.code)
          .join(", ")}`,
      );
    l.publishedVersion = version;
    l.visibility = visibility;
    l.status = "published";
    l.updatedAt = this.now();
    return l;
  }
  unpublish(user: string, id: string): Listing {
    const l = this.owned(user, id);
    l.visibility = "private";
    if (l.status === "published") l.status = "draft";
    return l;
  }

  get(user: string | null, id: string): Listing {
    return this.visible(user, id);
  }

  /** Public, published, not hidden. Ranked transparently (see rank.ts); returns never decide the order alone. */
  discover(): Listing[] {
    return [...this.listings.values()].filter(
      (l) => l.visibility === "public" && l.status === "published",
    );
  }

  // ------------------------------------------------------------------ independent backtests
  registerDataset(d: Omit<Dataset, "digest">): Dataset {
    if (!ID.test(d.id)) throw new MarketplaceError("bad-id", "bad dataset id");
    if (this.datasets.has(d.id)) throw new MarketplaceError("exists", "dataset ids are immutable");
    for (let i = 1; i < d.bars.length; i += 1)
      if (d.bars[i]!.t <= d.bars[i - 1]!.t)
        throw new MarketplaceError("bad-dataset", "bars must ascend");
    const ds = { ...d, bars: structuredClone(d.bars), digest: digest("seam.dataset/v1", d.bars) };
    this.datasets.set(d.id, ds);
    return ds;
  }

  runBacktest(
    user: string | null,
    id: string,
    version: number,
    datasetId: string,
    config: BacktestConfig,
  ): BacktestRecord {
    const l = this.visible(user, id);
    const v = this.versionOf(l, version);
    const ds = this.datasets.get(datasetId);
    if (!ds) throw new MarketplaceError("no-dataset", "unknown dataset");
    const bt = backtestability(v.graph);
    if (!bt.ok) throw new MarketplaceError("not-backtestable", bt.unsupported.join("; "));
    const result = backtest(
      ds.bars,
      interpretStrategy(v.graph, { quoteDecimals: ds.quoteDecimals }),
      config,
      (365 * 86_400) / ds.barSeconds,
    );
    const rec: BacktestRecord = {
      label: "backtest",
      version,
      graphDigest: v.graphDigest,
      datasetId,
      datasetDigest: ds.digest,
      source: ds.source,
      period: { from: ds.bars[0]!.t, to: ds.bars.at(-1)!.t, bars: ds.bars.length },
      config: { ...config },
      result,
      computedAt: this.now(),
      computedBy: "seam",
    };
    // Deterministic: the same version, dataset and config replace the earlier record instead of piling up.
    l.backtests = l.backtests.filter(
      (b) =>
        !(
          b.version === version &&
          b.datasetId === datasetId &&
          digest("c", b.config) === digest("c", config)
        ),
    );
    l.backtests.push(rec);
    return rec;
  }

  // ------------------------------------------------------------------ paper trading
  startPaper(
    user: string,
    id: string,
    version: number,
    feed: string,
    quoteDecimals: number,
    config: BacktestConfig,
  ): PaperSession {
    if (!(this.o.paperFeeds ?? []).includes(feed))
      throw new MarketplaceError("feed", "unknown paper feed");
    const l = this.visible(user, id);
    const v = this.versionOf(l, version);
    if (!backtestability(v.graph).ok)
      throw new MarketplaceError("not-backtestable", "strategy cannot be paper-traded");
    const s: PaperSession = {
      id: newId("paper"),
      label: "paper",
      listingId: id,
      version,
      graphDigest: v.graphDigest,
      owner: user,
      startedAt: this.now(),
      feed,
      quoteDecimals,
      config: { ...config },
      bars: [],
    };
    this.paper.set(s.id, s);
    return s;
  }

  /** Called by the trusted feed only. Bars before the session start or out of order are refused. */
  paperBar(feed: string, sessionId: string, bar: Bar): PaperSession {
    const s = this.paper.get(sessionId);
    if (!s) throw new MarketplaceError("not-found", "no such paper session");
    if (feed !== s.feed) throw new MarketplaceError("feed", "bar from the wrong feed");
    if (s.stoppedAt !== undefined)
      throw new MarketplaceError("stopped", "paper session is stopped");
    if (bar.t < s.startedAt)
      throw new MarketplaceError(
        "backfill",
        "paper trading cannot use bars from before it started",
      );
    if (bar.t > this.now() + 60) throw new MarketplaceError("future", "bar is in the future");
    const last = s.bars.at(-1);
    if (last && bar.t <= last.t) throw new MarketplaceError("order", "bars must ascend");
    s.bars.push({ ...bar });
    if (s.bars.length >= 3) {
      const v = this.versionOf(this.listings.get(s.listingId)!, s.version);
      const barSeconds = s.bars[1]!.t - s.bars[0]!.t;
      const r = backtest(
        s.bars,
        interpretStrategy(v.graph, { quoteDecimals: s.quoteDecimals }),
        s.config,
        (365 * 86_400) / barSeconds,
      );
      s.result = {
        ...r,
        label: "paper",
        assumptions: [...r.assumptions, "paper trading: simulated fills, no real orders"],
      };
    }
    return s;
  }
  /** Sessions a feed should deliver to (used by the worker's PaperFeed). */
  paperSessionsForFeed(feed: string): PaperSession[] {
    return [...this.paper.values()].filter((p) => p.feed === feed && !p.stoppedAt);
  }
  stopPaper(user: string, sessionId: string): PaperSession {
    const s = this.paper.get(sessionId);
    if (!s || s.owner !== user) throw new MarketplaceError("not-found", "no such paper session");
    s.stoppedAt ??= this.now();
    return s;
  }
  paperSessions(user: string, id: string): PaperSession[] {
    this.visible(user, id);
    return [...this.paper.values()].filter(
      (p) =>
        p.listingId === id && (p.owner === user || this.listings.get(id)!.visibility !== "private"),
    );
  }

  // ------------------------------------------------------------------ activation (pinned, per user)
  activate(
    user: string,
    id: string,
    req: {
      version: number;
      acknowledgeRisk: RiskLevel;
      mode?: "explicit-approval" | "bounded-automation";
      limits: Activation["limits"];
      durationSeconds: number;
    },
  ): Activation {
    const l = this.visible(user, id);
    if (l.status === "hidden" || l.status === "removed")
      throw new MarketplaceError("unavailable", "strategy is under moderation");
    if (l.creator !== user && l.publishedVersion !== req.version)
      throw new MarketplaceError(
        "not-published",
        "only the published version of someone else's strategy can be activated",
      );
    const v = this.versionOf(l, req.version);
    if (!v.review.passed)
      throw new MarketplaceError("review-failed", "strategy did not pass review");
    if (req.acknowledgeRisk !== v.review.riskLevel)
      throw new MarketplaceError(
        "risk-ack",
        `acknowledge risk level "${v.review.riskLevel}" to activate`,
      );
    const mode = req.mode ?? "explicit-approval";
    const lim = req.limits;
    const big = (s: string) => (/^(0|[1-9]\d*)$/.test(s) ? BigInt(s) : -1n);
    if (
      big(lim.maxSpendTotal) <= 0n ||
      big(lim.maxSpendPerExecution) <= 0n ||
      big(lim.maxSpendPerExecution) > big(lim.maxSpendTotal)
    )
      throw new MarketplaceError(
        "limits",
        "spend limits must be positive and per-execution <= total",
      );
    // The user's limits may only be tighter than the strategy's own protections.
    const prots = v.graph.nodes.flatMap((n) => (n.type === "protection" ? [n.config] : []));
    const stratMax = prots.reduce((a, p) => a + BigInt(p.maxSpend), 0n);
    if (big(lim.maxSpendTotal) > stratMax)
      throw new MarketplaceError("limits", "spend limit above the strategy's own maximum");
    if (lim.maxSlippageBps > Math.min(...prots.map((p) => p.maxSlippageBps)))
      throw new MarketplaceError("limits", "slippage above the strategy's protection");
    if (
      lim.maxExecutionsPerDay < 1 ||
      lim.maxExecutionsPerDay > Math.min(...prots.map((p) => p.dailyLimit))
    )
      throw new MarketplaceError("limits", "executions per day outside the strategy's protection");
    if (mode === "bounded-automation" && prots.some((p) => p.manualApproval))
      throw new MarketplaceError(
        "mode",
        "this strategy requires manual approval for every execution",
      );
    if (req.durationSeconds < 3600 || req.durationSeconds > 90 * 86_400)
      throw new MarketplaceError("duration", "activation must expire within 1 hour to 90 days");
    const t = this.now();
    const a: Activation = {
      id: newId("act"),
      listingId: id,
      version: v.version,
      graphDigest: v.graphDigest,
      owner: user,
      mode,
      limits: { ...lim },
      riskAcknowledged: req.acknowledgeRisk,
      createdAt: t,
      expiresAt: t + req.durationSeconds,
      revoked: false,
    };
    this.activations.set(a.id, a);
    return a;
  }
  revoke(user: string, activationId: string): Activation {
    const a = this.activations.get(activationId);
    if (!a || a.owner !== user) throw new MarketplaceError("not-found", "no such activation");
    a.revoked = true;
    return a;
  }
  /** Whether an activation may run now; a newer creator version is reported, never applied. */
  activationStatus(activationId: string): {
    runnable: boolean;
    reasons: string[];
    newerVersion?: number;
  } {
    const a = this.activations.get(activationId);
    if (!a) return { runnable: false, reasons: ["unknown activation"] };
    const l = this.listings.get(a.listingId)!;
    const reasons: string[] = [];
    if (a.revoked) reasons.push("revoked");
    if (this.now() >= a.expiresAt) reasons.push("expired");
    if (l.status === "hidden" || l.status === "removed")
      reasons.push(`strategy ${l.status} by moderation`);
    const newer =
      l.publishedVersion && l.publishedVersion > a.version ? l.publishedVersion : undefined;
    return { runnable: reasons.length === 0, reasons, newerVersion: newer };
  }
  activationsOf(user: string): Activation[] {
    return [...this.activations.values()].filter((a) => a.owner === user);
  }

  // ------------------------------------------------------------------ verified live record
  async recordLive(activationId: string, txHash: string): Promise<LiveExecution> {
    const a = this.activations.get(activationId);
    if (!a) throw new MarketplaceError("not-found", "no such activation");
    if (!this.o.verifyExecution)
      throw new MarketplaceError("unverifiable", "no execution verifier configured");
    if (!/^0x[0-9a-f]{64}$/.test(txHash))
      throw new MarketplaceError("bad-tx", "tx hash must be 32-byte lowercase hex");
    const l = this.listings.get(a.listingId)!;
    if (l.live.some((x) => x.txHash === txHash))
      throw new MarketplaceError("duplicate", "execution already recorded");
    const r = await this.o.verifyExecution({
      txHash,
      account: a.owner,
      graphDigest: a.graphDigest,
    });
    if (!r.ok) throw new MarketplaceError("not-verified", r.reason);
    const e: LiveExecution = {
      label: "live",
      listingId: l.id,
      version: a.version,
      account: a.owner,
      txHash,
      block: r.block,
      verifiedAt: this.now(),
    };
    l.live.push(e);
    return e;
  }

  // ------------------------------------------------------------------ reporting and moderation
  report(reporter: string, id: string, reason: string): Listing {
    const l = this.visible(reporter, id);
    if (reporter === l.creator)
      throw new MarketplaceError("self-report", "creators cannot report their own strategy");
    if (!l.reports.some((r) => r.reporter === reporter))
      l.reports.push({ reporter, reason: reason.slice(0, 500), at: this.now() });
    if (l.status === "published" && l.reports.length >= (this.o.reportThreshold ?? 3)) {
      l.status = "hidden";
      l.moderation.push({
        moderator: "system",
        action: "hide",
        note: `${l.reports.length} reports`,
        at: this.now(),
      });
    }
    return l;
  }
  moderate(
    moderator: string,
    id: string,
    action: "hide" | "restore" | "remove",
    note: string,
  ): Listing {
    if (!(this.o.moderators ?? []).includes(moderator))
      throw new MarketplaceError("forbidden", "not a moderator");
    const l = this.listings.get(id);
    if (!l) throw new MarketplaceError("not-found", "no such strategy");
    if (!note.trim()) throw new MarketplaceError("note", "moderation needs a note");
    l.status =
      action === "restore"
        ? l.publishedVersion
          ? "published"
          : "draft"
        : action === "hide"
          ? "hidden"
          : "removed";
    if (action === "restore") l.reports = [];
    l.moderation.push({ moderator, action, note: note.slice(0, 500), at: this.now() });
    return l;
  }

  // ------------------------------------------------------------------ helpers
  private owned(user: string, id: string): Listing {
    const l = this.listings.get(id);
    if (!l || l.creator !== user) throw new MarketplaceError("not-found", "no such strategy");
    return l;
  }
  private visible(user: string | null, id: string): Listing {
    const l = this.listings.get(id);
    if (!l) throw new MarketplaceError("not-found", "no such strategy");
    if (l.creator === user) return l;
    if (l.visibility === "private" || l.status === "removed" || l.status === "draft")
      throw new MarketplaceError("not-found", "no such strategy");
    return l;
  }
  private versionOf(l: Listing, version: number): StrategyVersion {
    const v = l.versions.find((x) => x.version === version);
    if (!v) throw new MarketplaceError("no-version", "no such version");
    return v;
  }

  /** Persistable snapshot (JSON-safe except bigint-free by construction). */
  snapshot(): {
    listings: Listing[];
    datasets: Dataset[];
    paper: PaperSession[];
    activations: Activation[];
  } {
    return structuredClone({
      listings: [...this.listings.values()],
      datasets: [...this.datasets.values()],
      paper: [...this.paper.values()],
      activations: [...this.activations.values()],
    });
  }
  static restore(
    o: MarketplaceOptions,
    s: ReturnType<StrategyMarketplace["snapshot"]>,
  ): StrategyMarketplace {
    const m = new StrategyMarketplace(o);
    for (const l of s.listings) m.listings.set(l.id, structuredClone(l));
    for (const d of s.datasets) m.datasets.set(d.id, structuredClone(d));
    for (const p of s.paper) m.paper.set(p.id, structuredClone(p));
    for (const a of s.activations) m.activations.set(a.id, structuredClone(a));
    return m;
  }
}
