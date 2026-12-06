/**
 * Transparent ranking. Returns are deliberately NOT a ranking input: high backtest returns are the easiest number to
 * overfit or fake. The score combines safety (review risk), evidence (verified live executions, paper history,
 * independent backtest coverage), drawdown control and freshness, minus open reports. Every component is returned.
 */
import type { Listing } from "./marketplace.js";

export interface RankComponent {
  name: string;
  weight: number;
  value: number; // 0..1
  points: number; // weight * value * 100
  basis: string;
}
export interface RankedListing {
  listing: Listing;
  score: number;
  components: RankComponent[];
  trackRecords: { backtests: number; paperSessions: number; liveExecutions: number };
}
export type SortKey = "transparent" | "newest" | "lowest-drawdown" | "most-verified";

export const RANK_WEIGHTS = {
  safety: 0.35,
  evidence: 0.3,
  drawdown: 0.2,
  freshness: 0.15,
} as const;

export function rankListings(
  listings: Listing[],
  opts: { now: number; paperSessionsOf?: (id: string) => number; sort?: SortKey },
): RankedListing[] {
  const ranked = listings.map((l) => {
    const v = l.versions.find((x) => x.version === l.publishedVersion) ?? l.versions.at(-1)!;
    const bts = l.backtests.filter((b) => b.version === v.version);
    const live = l.live.filter((x) => x.version === v.version).length;
    const paper = opts.paperSessionsOf?.(l.id) ?? 0;
    const worstDd = bts.length ? Math.max(...bts.map((b) => b.result.maxDrawdown)) : null;
    const ageDays = (opts.now - l.updatedAt) / 86_400;
    const comps: RankComponent[] = [
      {
        name: "safety",
        weight: RANK_WEIGHTS.safety,
        value: 1 - v.review.riskScore / 100,
        points: 0,
        basis: `review risk score ${v.review.riskScore}/100 (${v.review.riskLevel})`,
      },
      {
        name: "evidence",
        weight: RANK_WEIGHTS.evidence,
        value: Math.min(
          1,
          0.5 * Math.min(1, Math.log10(1 + live) / 2) +
            0.25 * Math.min(1, paper / 3) +
            0.25 * Math.min(1, bts.length / 3),
        ),
        points: 0,
        basis: `${live} verified live executions, ${paper} paper sessions, ${bts.length} SEAM-run backtests`,
      },
      {
        name: "drawdown control",
        weight: RANK_WEIGHTS.drawdown,
        value: worstDd === null ? 0 : Math.max(0, 1 - worstDd),
        points: 0,
        basis:
          worstDd === null
            ? "no backtest yet"
            : `worst backtest drawdown ${(worstDd * 100).toFixed(1)}%`,
      },
      {
        name: "freshness",
        weight: RANK_WEIGHTS.freshness,
        value: Math.max(0, 1 - ageDays / 180),
        points: 0,
        basis: `last updated ${Math.floor(ageDays)} days ago`,
      },
    ];
    for (const c of comps) c.points = Math.round(c.weight * c.value * 1000) / 10;
    const penalty = Math.min(30, l.reports.length * 10);
    if (penalty)
      comps.push({
        name: "open reports",
        weight: 0,
        value: 0,
        points: -penalty,
        basis: `${l.reports.length} open reports`,
      });
    const score = Math.max(0, Math.round(comps.reduce((a, c) => a + c.points, 0) * 10) / 10);
    return {
      listing: l,
      score,
      components: comps,
      trackRecords: { backtests: bts.length, paperSessions: paper, liveExecutions: live },
      _dd: worstDd,
    };
  });
  const sort = opts.sort ?? "transparent";
  ranked.sort((a, b) => {
    if (sort === "newest")
      return b.listing.updatedAt - a.listing.updatedAt || a.listing.id.localeCompare(b.listing.id);
    if (sort === "lowest-drawdown")
      return (a._dd ?? 2) - (b._dd ?? 2) || a.listing.id.localeCompare(b.listing.id);
    if (sort === "most-verified")
      return (
        b.trackRecords.liveExecutions - a.trackRecords.liveExecutions ||
        a.listing.id.localeCompare(b.listing.id)
      );
    return b.score - a.score || a.listing.id.localeCompare(b.listing.id);
  });
  return ranked.map(({ _dd, ...r }) => (void _dd, r));
}
