/**
 * Guard between an AI assistant and execution. The model may only *propose* typed actions; the
 * guard validates each one deterministically against the user's intent and permissions. It
 * rejects raw calldata, permission/limit changes and anything outside the intent's bounds. The
 * model's text is never trusted as an instruction to change policy.
 */
import { z } from "zod";
import type { FinancialIntent } from "./schema.js";

const uint = z.string().regex(/^(0|[1-9]\d*)$/);

export const ProposedAction = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("swap"),
      protocol: z.string(),
      sell: z.string(),
      buy: z.string(),
      amount: uint,
      maxSlippageBps: z.number().int().min(0),
    })
    .strict(),
  z
    .object({ type: z.literal("deposit"), protocol: z.string(), asset: z.string(), amount: uint })
    .strict(),
  z
    .object({ type: z.literal("withdraw"), protocol: z.string(), asset: z.string(), amount: uint })
    .strict(),
  z
    .object({ type: z.literal("repay"), protocol: z.string(), asset: z.string(), amount: uint })
    .strict(),
  z.object({ type: z.literal("notify"), message: z.string().max(500) }).strict(),
]);
export type ProposedAction = z.infer<typeof ProposedAction>;

export interface GuardDecision {
  allowed: boolean;
  action?: ProposedAction;
  /** Whether the user must still approve (always true outside bounded automation). */
  requiresUserApproval: boolean;
  reasons: string[];
}

const FORBIDDEN_KEYS = [
  "calldata",
  "data",
  "callData",
  "policy",
  "limits",
  "allowedProtocols",
  "allowedAssets",
  "authorization",
  "recipient",
  "spender",
  "approve",
  "permissions",
];

function findForbidden(raw: unknown, path = ""): string[] {
  if (typeof raw !== "object" || raw === null) return [];
  const hits: string[] = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.includes(k)) hits.push(path + k);
    hits.push(...findForbidden(v, `${path}${k}.`));
  }
  return hits;
}

export function guardProposal(
  raw: unknown,
  intent: FinancialIntent,
  nowSeconds: number,
): GuardDecision {
  const forbidden = findForbidden(raw);
  if (forbidden.length) {
    return {
      allowed: false,
      requiresUserApproval: true,
      reasons: [`AI proposals cannot set ${forbidden.join(", ")}`],
    };
  }
  const parsed = ProposedAction.safeParse(raw);
  if (!parsed.success) {
    return {
      allowed: false,
      requiresUserApproval: true,
      reasons: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
    };
  }
  const a = parsed.data;
  const reasons: string[] = [];
  if (intent.revoked) reasons.push("intent revoked");
  if (nowSeconds >= intent.expiresAt) reasons.push("intent expired");
  if (intent.authorization === "read-only")
    reasons.push("read-only mode: no actions can be proposed for execution");
  if (a.type !== "notify") {
    if (!intent.allowedProtocols.includes(a.protocol))
      reasons.push(`protocol ${a.protocol} is not allowed`);
    const assets = a.type === "swap" ? [a.sell, a.buy] : [a.asset];
    for (const asset of assets)
      if (!intent.allowedAssets.includes(asset)) reasons.push(`asset ${asset} is not allowed`);
    const amount = BigInt(a.amount);
    if (amount === 0n) reasons.push("amount must be positive");
    if (a.type !== "withdraw" && amount > BigInt(intent.limits.maxSpendPerExecution))
      reasons.push("amount exceeds the per-execution limit");
    if (a.type === "swap" && a.maxSlippageBps > intent.limits.maxSlippageBps)
      reasons.push("slippage exceeds the intent limit");
  }
  return {
    allowed: reasons.length === 0,
    action: reasons.length === 0 ? a : undefined,
    requiresUserApproval: a.type !== "notify" && intent.authorization !== "bounded-automation",
    reasons,
  };
}
