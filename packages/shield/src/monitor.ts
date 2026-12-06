/**
 * Position protection: compares a fresh snapshot with thresholds (and the previous snapshot) and
 * produces notification events. It only observes and recommends; protective transactions still go
 * through the Financial Engine with the user's authorization. It cannot guarantee that losses or
 * liquidations are prevented.
 */
import type { SeamEvent } from "@seam/notifications";

export interface PositionSnapshot {
  userId: string;
  observedAt: number;
  loans?: { id: string; healthFactorWad: bigint }[];
  stablecoins?: { assetId: string; priceWad: bigint }[];
  oracles?: { feedId: string; updatedAt: number; maxAgeSeconds: number }[];
  pools?: { id: string; liquidityWad: bigint }[];
  ranges?: { positionId: string; lowerWad: bigint; upperWad: bigint; currentWad: bigint }[];
  protocols?: { id: string; paused: boolean }[];
}

export interface MonitorThresholds {
  /** Warn below this health factor (WAD); critical below `criticalHealthFactorWad`. */
  warnHealthFactorWad: bigint;
  criticalHealthFactorWad: bigint;
  depegBps: bigint;
  liquidityDropBps: bigint;
}

export const DEFAULT_THRESHOLDS: MonitorThresholds = {
  warnHealthFactorWad: 1_300_000_000_000_000_000n,
  criticalHealthFactorWad: 1_100_000_000_000_000_000n,
  depegBps: 100n,
  liquidityDropBps: 3000n,
};

const WAD = 10n ** 18n;
const abs = (x: bigint) => (x < 0n ? -x : x);
const fmt = (w: bigint) => {
  const s = (abs(w) * 10000n) / WAD;
  return `${w < 0n ? "-" : ""}${s / 10000n}.${String(s % 10000n).padStart(4, "0")}`;
};

export function evaluatePositions(
  snap: PositionSnapshot,
  previous: PositionSnapshot | undefined,
  t: MonitorThresholds = DEFAULT_THRESHOLDS,
): SeamEvent[] {
  const out: SeamEvent[] = [];
  const ev = (
    type: SeamEvent["type"],
    severity: SeamEvent["severity"],
    subject: string,
    title: string,
    detail: string,
    value?: number,
  ) =>
    out.push({
      id: `${snap.userId}:${type}:${subject}:${snap.observedAt}`,
      userId: snap.userId,
      type,
      severity,
      subject,
      title,
      detail,
      value,
      occurredAt: snap.observedAt,
    });

  for (const l of snap.loans ?? []) {
    if (l.healthFactorWad < t.criticalHealthFactorWad)
      ev(
        "liquidation-risk",
        "critical",
        l.id,
        "Loan close to liquidation",
        `Health factor ${fmt(l.healthFactorWad)}. Consider repaying or adding collateral.`,
      );
    else if (l.healthFactorWad < t.warnHealthFactorWad)
      ev(
        "liquidation-risk",
        "warning",
        l.id,
        "Loan health is falling",
        `Health factor ${fmt(l.healthFactorWad)}.`,
      );
  }
  for (const s of snap.stablecoins ?? []) {
    const devBps = (abs(s.priceWad - WAD) * 10000n) / WAD;
    if (devBps >= t.depegBps)
      ev(
        "depeg",
        devBps >= t.depegBps * 5n ? "critical" : "warning",
        s.assetId,
        "Stablecoin off its peg",
        `Price ${fmt(s.priceWad)} (${devBps} bps from 1.00).`,
        Number(devBps),
      );
  }
  for (const o of snap.oracles ?? []) {
    const age = snap.observedAt - o.updatedAt;
    if (age > o.maxAgeSeconds)
      ev(
        "outage",
        "warning",
        o.feedId,
        "Price feed is stale",
        `Last update ${age}s ago (limit ${o.maxAgeSeconds}s). Automation that depends on it should pause.`,
      );
  }
  const prevPools = new Map((previous?.pools ?? []).map((p) => [p.id, p.liquidityWad]));
  for (const p of snap.pools ?? []) {
    const before = prevPools.get(p.id);
    if (before && before > 0n && p.liquidityWad < before) {
      const drop = ((before - p.liquidityWad) * 10000n) / before;
      if (drop >= t.liquidityDropBps)
        ev(
          "outage",
          "warning",
          p.id,
          "Pool liquidity fell sharply",
          `Liquidity down ${drop} bps since the last check.`,
          Number(drop),
        );
    }
  }
  for (const r of snap.ranges ?? [])
    if (r.currentWad < r.lowerWad || r.currentWad > r.upperWad)
      ev(
        "strategy",
        "warning",
        r.positionId,
        "Liquidity position out of range",
        `Price ${fmt(r.currentWad)} is outside ${fmt(r.lowerWad)}–${fmt(r.upperWad)}; it earns no fees until rebalanced.`,
      );
  for (const p of snap.protocols ?? [])
    if (p.paused)
      ev(
        "security",
        "critical",
        p.id,
        "Protocol paused",
        `${p.id} reports paused. Automated actions on it are stopped.`,
      );
  return out;
}
