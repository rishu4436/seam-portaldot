/**
 * Strategy Marketplace routes. Reads of public strategies need no sign-in; every write is tied to the signed-in
 * wallet. Backtests are computed by the server from registered datasets; clients cannot submit results, paper bars
 * or live records (those come from the worker and the receipt verifier).
 */
import { z } from "zod";
import type { StrategyGraph } from "@seam/intents";
import {
  MarketplaceError,
  rankListings,
  type PaperSession,
  type SortKey,
  type StrategyMarketplace,
} from "@seam/strategies";
import { HttpError } from "./http.js";

const param = z.union([z.string().max(128), z.number().finite()]);
const params = z
  .record(z.string().max(40), param)
  .refine((p) => Object.keys(p).length <= 16, "too many params");
const nodeId = z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/);
export const graphSchema = z
  .object({
    nodes: z
      .array(
        z.discriminatedUnion("type", [
          z
            .object({ id: nodeId, type: z.literal("trigger"), kind: z.string().max(32), params })
            .strict(),
          z
            .object({ id: nodeId, type: z.literal("condition"), kind: z.string().max(32), params })
            .strict(),
          z
            .object({
              id: nodeId,
              type: z.literal("action"),
              kind: z.string().max(32),
              protocol: z.string().max(64).optional(),
              params,
            })
            .strict(),
          z
            .object({
              id: nodeId,
              type: z.literal("protection"),
              config: z
                .object({
                  maxSpend: z.string().regex(/^(0|[1-9]\d{0,38})$/),
                  maxLossBps: z.number().int().min(0).max(10_000).optional(),
                  minLiquidity: z
                    .string()
                    .regex(/^(0|[1-9]\d{0,38})$/)
                    .optional(),
                  maxSlippageBps: z.number().int(),
                  dailyLimit: z.number().int(),
                  cooldownSeconds: z.number().int(),
                  manualApproval: z.boolean(),
                })
                .strict(),
            })
            .strict(),
        ]),
      )
      .min(1)
      .max(64),
    edges: z.array(z.object({ from: nodeId, to: nodeId }).strict()).max(128),
  })
  .strict();
const slug = z.string().regex(/^[a-z0-9][-a-z0-9]{2,63}$/);
const createSchema = z
  .object({
    id: slug,
    title: z.string().min(3).max(80),
    description: z.string().max(4000),
    objective: z.string().max(200),
    graph: graphSchema,
  })
  .strict();
const bt = z
  .object({
    version: z.number().int().min(1),
    datasetId: slug,
    initialQuote: z.number().positive().max(1e12),
    feeBps: z.number().min(0).max(1000),
    slippageBps: z.number().min(0).max(1000),
  })
  .strict();
const paperSchema = z
  .object({
    version: z.number().int().min(1),
    initialQuote: z.number().positive().max(1e12),
    feeBps: z.number().min(0).max(1000),
    slippageBps: z.number().min(0).max(1000),
  })
  .strict();
/** The only paper feed the API accepts sessions for: bars are pushed by the SEAM worker, never by clients. */
export const PAPER_FEED = "seam-worker";
/** Paper prices are tPOT-quoted (native, 14 decimals). */
const PAPER_QUOTE_DECIMALS = 14;
const paperView = (p: PaperSession, me: string) => ({
  id: p.id,
  label: p.label,
  listingId: p.listingId,
  version: p.version,
  feed: p.feed,
  mine: p.owner === me,
  startedAt: p.startedAt,
  stoppedAt: p.stoppedAt ?? null,
  bars: p.bars.length,
  lastBarAt: p.bars.at(-1)?.t ?? null,
  config: p.config,
  result: p.result ?? null,
});
const activateSchema = z
  .object({
    version: z.number().int().min(1),
    acknowledgeRisk: z.enum(["low", "medium", "high"]),
    mode: z.enum(["explicit-approval", "bounded-automation"]).optional(),
    limits: z
      .object({
        maxSpendTotal: z.string().regex(/^[1-9]\d{0,38}$/),
        maxSpendPerExecution: z.string().regex(/^[1-9]\d{0,38}$/),
        maxSlippageBps: z.number().int().min(0).max(500),
        maxExecutionsPerDay: z.number().int().min(1).max(96),
      })
      .strict(),
    durationSeconds: z.number().int(),
  })
  .strict();

const toGraph = (id: string, g: z.infer<typeof graphSchema>): StrategyGraph =>
  ({ id, version: 0, nodes: g.nodes, edges: g.edges }) as StrategyGraph;

export async function strategyRoute(
  method: string,
  path: string,
  query: URLSearchParams,
  m: StrategyMarketplace | undefined,
  user: () => string,
  optionalUser: () => string | null,
  body: () => Promise<unknown>,
  nowSec: () => number,
): Promise<unknown | undefined> {
  if (
    !path.startsWith("/v1/strategies") &&
    !path.startsWith("/v1/activations") &&
    !path.startsWith("/v1/paper/")
  )
    return undefined;
  if (!m)
    throw new HttpError(
      503,
      "The strategy marketplace is not configured.",
      "strategies-unconfigured",
    );
  try {
    if (method === "GET" && path === "/v1/strategies") {
      const sort = (query.get("sort") ?? "transparent") as SortKey;
      if (!["transparent", "newest", "lowest-drawdown", "most-verified"].includes(sort))
        throw new HttpError(400, "Unknown sort.", "bad-request");
      return {
        strategies: rankListings(m.discover(), { now: nowSec(), sort }).map((r) => ({
          id: r.listing.id,
          creator: r.listing.creator,
          title: r.listing.title,
          objective: r.listing.objective,
          version: r.listing.publishedVersion,
          risk: r.listing.versions.find((v) => v.version === r.listing.publishedVersion)?.review
            .riskLevel,
          score: r.score,
          components: r.components,
          trackRecords: r.trackRecords,
          updatedAt: r.listing.updatedAt,
        })),
        ranking:
          "safety, evidence, drawdown control and freshness; returns are not a ranking input",
      };
    }
    if (method === "POST" && path === "/v1/strategies") {
      const b = createSchema.parse(await body());
      return { strategy: m.create(user(), { ...b, graph: toGraph(b.id, b.graph) }) };
    }
    const ps = path.match(/^\/v1\/paper\/([-a-zA-Z0-9_]{1,80})\/stop$/);
    if (method === "POST" && ps) {
      const me = user();
      return { session: paperView(m.stopPaper(me, ps[1]!), me) };
    }
    if (method === "GET" && path === "/v1/activations")
      return { activations: m.activationsOf(user()) };
    const rv = path.match(/^\/v1\/activations\/([-a-z0-9]{1,64})\/revoke$/);
    if (method === "POST" && rv) return { activation: m.revoke(user(), rv[1]!) };
    const st = path.match(/^\/v1\/activations\/([-a-z0-9]{1,64})$/);
    if (method === "GET" && st) {
      const a = m.activationsOf(user()).find((x) => x.id === st[1]);
      if (!a) throw new HttpError(404, "Activation not found.", "not-found");
      return { activation: a, status: m.activationStatus(a.id) };
    }

    const sm = path.match(/^\/v1\/strategies\/([a-z0-9][-a-z0-9]{2,63})(?:\/([a-z-]+))?$/);
    if (!sm) return undefined;
    const [, id, sub] = sm as unknown as [string, string, string | undefined];
    if (method === "GET" && sub === "paper") {
      const me = user();
      return {
        sessions: m.paperSessions(me, id).map((p) => paperView(p, me)),
        feed: PAPER_FEED,
        note: "Paper trading: simulated fills on live prices from the SEAM worker feed; no real orders.",
      };
    }
    if (method === "GET" && !sub) {
      const l = m.get(optionalUser(), id);
      return {
        strategy: l,
        trackRecords: {
          backtest: l.backtests,
          live: l.live,
          note: "Backtest, paper and live records are separate and never combined.",
        },
      };
    }
    if (method !== "POST") return undefined;
    const b = (await body()) as Record<string, unknown>;
    switch (sub) {
      case "versions": {
        const v = z
          .object({ graph: graphSchema, changelog: z.string().max(500) })
          .strict()
          .parse(b);
        return { version: m.addVersion(user(), id, toGraph(id, v.graph), v.changelog) };
      }
      case "publish": {
        const v = z
          .object({ version: z.number().int().min(1), visibility: z.enum(["public", "unlisted"]) })
          .strict()
          .parse(b);
        return { strategy: m.publish(user(), id, v.version, v.visibility) };
      }
      case "unpublish":
        return { strategy: m.unpublish(user(), id) };
      case "backtests": {
        const v = bt.parse(b);
        return {
          backtest: m.runBacktest(optionalUser(), id, v.version, v.datasetId, {
            initialQuote: v.initialQuote,
            feeBps: v.feeBps,
            slippageBps: v.slippageBps,
          }),
        };
      }
      case "fork": {
        const v = z
          .object({ version: z.number().int().min(1), newId: slug })
          .strict()
          .parse(b);
        return { strategy: m.fork(user(), id, v.version, v.newId) };
      }
      case "paper": {
        const v = paperSchema.parse(b);
        const me = user();
        const session = m.startPaper(me, id, v.version, PAPER_FEED, PAPER_QUOTE_DECIMALS, {
          initialQuote: v.initialQuote,
          feeBps: v.feeBps,
          slippageBps: v.slippageBps,
        });
        return { session: paperView(session, me) };
      }
      case "activate":
        return { activation: m.activate(user(), id, activateSchema.parse(b)), unsigned: true };
      case "report": {
        const v = z
          .object({ reason: z.string().min(3).max(500) })
          .strict()
          .parse(b);
        m.report(user(), id, v.reason);
        return { ok: true };
      }
      default:
        return undefined;
    }
  } catch (e) {
    if (e instanceof MarketplaceError) {
      const status = e.code === "not-found" ? 404 : e.code === "forbidden" ? 403 : 422;
      throw new HttpError(status, e.message, `strategy-${e.code}`);
    }
    throw e;
  }
}
