/**
 * No-code strategy graphs: triggers -> conditions -> actions, guarded by protection nodes.
 * Validation rejects cycles (unbounded loops), unreachable or orphan nodes, unsupported
 * protocols, actions without spend limits and impossible dependencies before activation.
 */

export type TriggerKind =
  | "interval"
  | "price"
  | "volatility"
  | "allocation"
  | "health-factor"
  | "funding-rate"
  | "yield"
  | "liquidity"
  | "event";
export type ConditionKind =
  | "gt"
  | "lt"
  | "pct-change"
  | "time-window"
  | "balance"
  | "risk-score"
  | "protocol-status"
  | "max-fees"
  | "min-net-benefit";
export type ActionKind =
  | "swap"
  | "buy"
  | "sell"
  | "deposit"
  | "withdraw"
  | "stake"
  | "unstake"
  | "repay"
  | "rebalance"
  | "claim-rewards"
  | "notify"
  | "request-approval";

export interface ProtectionConfig {
  maxSpend: string;
  maxLossBps?: number;
  minLiquidity?: string;
  maxSlippageBps: number;
  dailyLimit: number;
  cooldownSeconds: number;
  manualApproval: boolean;
}

export type StrategyNode =
  | { id: string; type: "trigger"; kind: TriggerKind; params: Record<string, string | number> }
  | { id: string; type: "condition"; kind: ConditionKind; params: Record<string, string | number> }
  | {
      id: string;
      type: "action";
      kind: ActionKind;
      protocol?: string;
      params: Record<string, string | number>;
    }
  | { id: string; type: "protection"; config: ProtectionConfig };

export interface StrategyGraph {
  id: string;
  version: number;
  nodes: StrategyNode[];
  edges: { from: string; to: string }[];
}

export interface StrategyValidationContext {
  supportedProtocols: string[];
  /** Max total spend permitted for any single strategy, base units. */
  maxSpendCeiling: bigint;
  minCooldownSeconds: number;
}

export interface StrategyIssue {
  node?: string;
  code: string;
  message: string;
}

const SPENDING: ActionKind[] = ["swap", "buy", "sell", "deposit", "stake", "repay", "rebalance"];
const NEEDS_PROTOCOL: ActionKind[] = [
  "swap",
  "buy",
  "sell",
  "deposit",
  "withdraw",
  "stake",
  "unstake",
  "repay",
  "rebalance",
  "claim-rewards",
];

export function validateStrategy(
  g: StrategyGraph,
  ctx: StrategyValidationContext,
): StrategyIssue[] {
  const issues: StrategyIssue[] = [];
  const byId = new Map<string, StrategyNode>();
  for (const n of g.nodes) {
    if (byId.has(n.id))
      issues.push({ node: n.id, code: "duplicate-node", message: "duplicate node id" });
    byId.set(n.id, n);
  }
  const out = new Map<string, string[]>();
  const indeg = new Map<string, number>();
  for (const n of g.nodes) {
    out.set(n.id, []);
    indeg.set(n.id, 0);
  }
  for (const e of g.edges) {
    if (!byId.has(e.from) || !byId.has(e.to)) {
      issues.push({
        code: "dangling-edge",
        message: `edge ${e.from} -> ${e.to} references a missing node`,
      });
      continue;
    }
    if (byId.get(e.to)!.type === "trigger")
      issues.push({ node: e.to, code: "trigger-input", message: "triggers cannot have inputs" });
    out.get(e.from)!.push(e.to);
    indeg.set(e.to, indeg.get(e.to)! + 1);
  }
  // Kahn's algorithm: any node left over is part of a cycle.
  const queue = [...indeg.entries()].filter(([, d]) => d === 0).map(([id]) => id);
  const deg = new Map(indeg);
  let visited = 0;
  while (queue.length) {
    const id = queue.shift()!;
    visited += 1;
    for (const nx of out.get(id) ?? []) {
      deg.set(nx, deg.get(nx)! - 1);
      if (deg.get(nx) === 0) queue.push(nx);
    }
  }
  if (visited < g.nodes.length)
    issues.push({
      code: "cycle",
      message: "strategy graph contains a loop; loops are not allowed",
    });

  const triggers = g.nodes.filter((n) => n.type === "trigger");
  if (triggers.length === 0)
    issues.push({ code: "no-trigger", message: "a strategy needs at least one trigger" });
  // Reachability from triggers and the set of protections guarding each action.
  const reachable = new Set<string>();
  const guards = new Map<string, Set<string>>();
  const walk = (id: string, seenProtections: Set<string>, path: Set<string>) => {
    if (path.has(id)) return; // cycle already reported
    reachable.add(id);
    const node = byId.get(id)!;
    const prot = node.type === "protection" ? new Set([...seenProtections, id]) : seenProtections;
    if (node.type === "action") {
      const g0 = guards.get(id);
      // An action is guarded only if every path into it passes a protection: keep the intersection.
      guards.set(
        id,
        g0 === undefined ? new Set(prot) : new Set([...g0].filter((x) => prot.has(x))),
      );
    }
    const next = new Set(path).add(id);
    for (const nx of out.get(id) ?? []) walk(nx, prot, next);
  };
  for (const t of triggers) walk(t.id, new Set(), new Set());
  let totalSpend = 0n;
  for (const n of g.nodes) {
    if (!reachable.has(n.id))
      issues.push({
        node: n.id,
        code: "unreachable",
        message: "node is not reachable from any trigger",
      });
    if (n.type === "action") {
      if (NEEDS_PROTOCOL.includes(n.kind)) {
        if (!n.protocol)
          issues.push({ node: n.id, code: "no-protocol", message: `${n.kind} needs a protocol` });
        else if (!ctx.supportedProtocols.includes(n.protocol))
          issues.push({
            node: n.id,
            code: "unsupported-protocol",
            message: `${n.protocol} is not a verified protocol`,
          });
      }
      if (SPENDING.includes(n.kind)) {
        const gs = guards.get(n.id);
        if (!gs || gs.size === 0)
          issues.push({
            node: n.id,
            code: "unguarded-spend",
            message: "spending action is not behind a protection node on every path",
          });
      }
      if ((out.get(n.id) ?? []).some((nx) => byId.get(nx)?.type === "trigger")) {
        issues.push({ node: n.id, code: "self-trigger", message: "actions cannot feed triggers" });
      }
    }
    if (n.type === "protection") {
      const c = n.config;
      const max = /^\d+$/.test(c.maxSpend) ? BigInt(c.maxSpend) : null;
      if (max === null || max === 0n)
        issues.push({
          node: n.id,
          code: "unbounded-spend",
          message: "maxSpend must be a positive integer",
        });
      else totalSpend += max;
      if (c.maxSlippageBps < 0 || c.maxSlippageBps > 500)
        issues.push({ node: n.id, code: "slippage", message: "max slippage must be 0-500 bps" });
      if (!Number.isInteger(c.dailyLimit) || c.dailyLimit < 1 || c.dailyLimit > 96)
        issues.push({ node: n.id, code: "daily-limit", message: "daily limit must be 1-96" });
      if (c.cooldownSeconds < ctx.minCooldownSeconds)
        issues.push({
          node: n.id,
          code: "cooldown",
          message: `cooldown below ${ctx.minCooldownSeconds}s`,
        });
    }
    if (n.type === "trigger" && n.kind === "interval") {
      const s = Number(n.params.everySeconds);
      if (!Number.isFinite(s) || s < ctx.minCooldownSeconds)
        issues.push({
          node: n.id,
          code: "interval",
          message: `interval must be at least ${ctx.minCooldownSeconds}s`,
        });
    }
  }
  if (totalSpend > ctx.maxSpendCeiling)
    issues.push({
      code: "spend-ceiling",
      message: "combined maxSpend exceeds the account ceiling",
    });
  return issues;
}
