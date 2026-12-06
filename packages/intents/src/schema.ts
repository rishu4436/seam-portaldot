/**
 * Versioned financial intent schema (seam.intent/v1). Amounts are integer base-unit strings so
 * nothing passes through floating point. Every intent is bounded: total and per-execution spend
 * caps, slippage and fee limits, an expiry, and an explicit authorization mode.
 */
import { z } from "zod";
import { digest } from "./canonical.js";

const uint = z.string().regex(/^(0|[1-9]\d*)$/, "integer base units as a decimal string");
const assetKey = z
  .string()
  .regex(
    /^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,64}\/[a-z0-9]+:[-.%a-zA-Z0-9]{1,128}$/,
    "chain-qualified asset key",
  );
const bps = z.number().int().min(0).max(10_000);
const id = z.string().regex(/^[a-zA-Z0-9][-_.a-zA-Z0-9]{0,63}$/);

export const AuthorizationMode = z.enum([
  "read-only",
  "planning",
  "explicit-approval",
  "bounded-automation",
]);
export type AuthorizationMode = z.infer<typeof AuthorizationMode>;

const Accumulate = z.object({
  kind: z.literal("accumulate"),
  buyAsset: assetKey,
  payAsset: assetKey,
  amountPerExecution: uint,
});
const AllocateYield = z.object({
  kind: z.literal("allocate-yield"),
  asset: assetKey,
  minNetAprBps: bps,
  maxAllocation: uint,
});
const Rebalance = z.object({
  kind: z.literal("rebalance"),
  targets: z.array(z.object({ asset: assetKey, weightBps: bps })).min(2),
  driftThresholdBps: bps.refine((v) => v > 0, "drift threshold must be positive"),
});
const Reinvest = z.object({
  kind: z.literal("reinvest"),
  position: id,
  rewardAsset: assetKey,
  minRewardAmount: uint,
});
const Repay = z.object({
  kind: z.literal("repay"),
  loan: id,
  asset: assetKey,
  amountPerExecution: uint,
});
const ReserveProfit = z.object({
  kind: z.literal("reserve-profit"),
  asset: assetKey,
  reserveAsset: assetKey,
  takeProfitBps: bps,
});
const ProtectPosition = z.object({
  kind: z.literal("protect-position"),
  loan: id,
  minHealthFactor: z.string().regex(/^\d+(\.\d{1,4})?$/),
  action: z.enum(["notify", "repay", "top-up"]),
});
const Refinance = z.object({
  kind: z.literal("refinance"),
  loan: id,
  minNetSavings: uint,
  horizonDays: z.number().int().min(1).max(3650),
});

export const Objective = z.discriminatedUnion("kind", [
  Accumulate,
  AllocateYield,
  Rebalance,
  Reinvest,
  Repay,
  ReserveProfit,
  ProtectPosition,
  Refinance,
]);
export type Objective = z.infer<typeof Objective>;

export const Condition = z.object({
  metric: z.enum(["price", "health-factor", "net-apr", "drift", "funding-rate", "balance", "gas"]),
  subject: z.string().min(1).max(160),
  op: z.enum(["gt", "gte", "lt", "lte"]),
  value: z.string().regex(/^-?\d+(\.\d+)?$/),
});

export const FinancialIntentV1 = z
  .object({
    version: z.literal("seam.intent/v1"),
    owner: z.object({ account: z.string().min(3).max(128), network: z.string() }),
    strategyId: id,
    network: z.string().regex(/^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,64}$/),
    allowedAssets: z.array(assetKey).min(1).max(32),
    allowedProtocols: z.array(id).max(16),
    objective: Objective,
    initialCapital: uint,
    capitalAsset: assetKey,
    limits: z.object({
      maxSpendTotal: uint,
      maxSpendPerExecution: uint,
      maxExecutionsPerDay: z.number().int().min(1).max(96),
      maxSlippageBps: bps.max(500, "slippage above 5% is not allowed"),
      maxFeeBps: bps.max(300),
      cooldownSeconds: z.number().int().min(60),
    }),
    conditions: z.array(Condition).max(16).default([]),
    schedule: z.object({ everySeconds: z.number().int().min(300).max(31_536_000) }).optional(),
    authorization: AuthorizationMode,
    createdAt: z.number().int().positive(),
    expiresAt: z.number().int().positive(),
    revoked: z.boolean().default(false),
    dependsOn: z.array(id).max(8).default([]),
    expectedOutcome: z.string().max(500),
  })
  .strict()
  .superRefine((v, ctx) => {
    // Refinements can run even when field checks failed, so convert defensively.
    const big = (x: unknown) =>
      typeof x === "string" && /^(0|[1-9]\d*)$/.test(x) ? BigInt(x) : null;
    const spendTotal = big(v.limits?.maxSpendTotal);
    const perExec = big(v.limits?.maxSpendPerExecution);
    const capital = big(v.initialCapital);
    if (spendTotal === null || perExec === null || capital === null) return;
    if (perExec === 0n)
      ctx.addIssue({
        code: "custom",
        path: ["limits", "maxSpendPerExecution"],
        message: "must be positive",
      });
    if (perExec > spendTotal)
      ctx.addIssue({
        code: "custom",
        path: ["limits", "maxSpendPerExecution"],
        message: "cannot exceed maxSpendTotal",
      });
    if (spendTotal > capital)
      ctx.addIssue({
        code: "custom",
        path: ["limits", "maxSpendTotal"],
        message: "cannot exceed initialCapital",
      });
    if (v.expiresAt <= v.createdAt)
      ctx.addIssue({ code: "custom", path: ["expiresAt"], message: "must be after createdAt" });
    if (v.expiresAt - v.createdAt > 366 * 86_400)
      ctx.addIssue({
        code: "custom",
        path: ["expiresAt"],
        message: "intents expire within one year",
      });
    if (!v.allowedAssets.includes(v.capitalAsset))
      ctx.addIssue({ code: "custom", path: ["capitalAsset"], message: "must be an allowed asset" });
    if (v.dependsOn.includes(v.strategyId))
      ctx.addIssue({
        code: "custom",
        path: ["dependsOn"],
        message: "an intent cannot depend on itself",
      });
    const assets: string[] = [];
    const o = v.objective;
    if (o.kind === "accumulate") {
      assets.push(o.buyAsset, o.payAsset);
      const amt = big(o.amountPerExecution);
      if (amt !== null && amt > perExec)
        ctx.addIssue({
          code: "custom",
          path: ["objective", "amountPerExecution"],
          message: "exceeds maxSpendPerExecution",
        });
      if (!v.schedule)
        ctx.addIssue({
          code: "custom",
          path: ["schedule"],
          message: "accumulation needs a schedule",
        });
    } else if (o.kind === "rebalance") {
      assets.push(...o.targets.map((t) => t.asset));
      const sum = o.targets.reduce((a, t) => a + t.weightBps, 0);
      if (sum !== 10_000)
        ctx.addIssue({
          code: "custom",
          path: ["objective", "targets"],
          message: `weights sum to ${sum} bps, need 10000`,
        });
      if (new Set(o.targets.map((t) => t.asset)).size !== o.targets.length)
        ctx.addIssue({
          code: "custom",
          path: ["objective", "targets"],
          message: "duplicate target asset",
        });
    } else if (o.kind === "allocate-yield" || o.kind === "repay") assets.push(o.asset);
    else if (o.kind === "reinvest") assets.push(o.rewardAsset);
    else if (o.kind === "reserve-profit") assets.push(o.asset, o.reserveAsset);
    for (const a of assets) {
      if (!v.allowedAssets.includes(a))
        ctx.addIssue({
          code: "custom",
          path: ["objective"],
          message: `${a} is not in allowedAssets`,
        });
    }
    if (v.authorization === "bounded-automation" && v.allowedProtocols.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["allowedProtocols"],
        message: "bounded automation needs an explicit protocol allow-list",
      });
    }
  });

export type FinancialIntent = z.infer<typeof FinancialIntentV1>;

export interface IntentValidation {
  ok: boolean;
  intent?: FinancialIntent;
  errors: { path: string; message: string }[];
}

export function validateIntent(input: unknown): IntentValidation {
  const r = FinancialIntentV1.safeParse(input);
  if (r.success) return { ok: true, intent: r.data, errors: [] };
  return {
    ok: false,
    errors: r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  };
}

export function intentDigest(intent: FinancialIntent): string {
  return digest("seam.intent/v1", intent);
}

export function intentActive(
  intent: FinancialIntent,
  nowSeconds: number,
): { active: boolean; reason?: string } {
  if (intent.revoked) return { active: false, reason: "revoked" };
  if (nowSeconds >= intent.expiresAt) return { active: false, reason: "expired" };
  if (nowSeconds < intent.createdAt) return { active: false, reason: "not yet valid" };
  return { active: true };
}
