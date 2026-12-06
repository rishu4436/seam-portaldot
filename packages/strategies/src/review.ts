/**
 * Pre-publication and pre-activation review. Structural validation comes from @seam/intents; on top of it this flags
 * patterns typical of malicious or misleading strategies. Anything with a "block" finding cannot be published or
 * activated. The review is deterministic and its findings are shown to users as-is.
 */
import {
  validateStrategy,
  type StrategyGraph,
  type StrategyValidationContext,
} from "@seam/intents";

export type Severity = "block" | "warn";
export interface Finding {
  severity: Severity;
  code: string;
  message: string;
  node?: string;
}
export type RiskLevel = "low" | "medium" | "high";
export interface ReviewResult {
  passed: boolean;
  findings: Finding[];
  /** 0 (safest) to 100. Components are listed so the number is never a black box. */
  riskScore: number;
  riskLevel: RiskLevel;
  riskComponents: { name: string; points: number }[];
  protocols: string[];
}

const EVM_ADDR = /0x[0-9a-fA-F]{40}\b/;
const SS58 = /\b[1-9A-HJ-NP-Za-km-z]{46,50}\b/;
const FORBIDDEN_PARAM_KEYS = new Set([
  "calldata",
  "data",
  "to",
  "recipient",
  "spender",
  "beneficiary",
  "payee",
  "destination",
  "approve",
  "allowance",
  "privatekey",
  "seed",
  "mnemonic",
]);
const TEXT_RULES: { re: RegExp; code: string; message: string; severity: Severity }[] = [
  {
    re: /\b(seed phrase|mnemonic|private key|recovery phrase|secret key)\b/i,
    code: "credential-request",
    message: "text mentions wallet secrets; SEAM never asks for them",
    severity: "block",
  },
  {
    re: /\b(guaranteed|risk[- ]free|no risk|can'?t lose|100% (safe|profit)|sure profit)\b/i,
    code: "misleading-claim",
    message: "text claims guaranteed or risk-free returns",
    severity: "block",
  },
  {
    re: /\b(ignore (all |any )?(previous|prior|above) instructions|system prompt|you are now|developer mode)\b/i,
    code: "prompt-injection",
    message: "text contains instructions aimed at an AI assistant",
    severity: "block",
  },
  {
    re: /(https?:\/\/|www\.|t\.me\/|discord\.gg)/i,
    code: "external-link",
    message: "external links are not shown; strategies must be self-contained",
    severity: "warn",
  },
];

function scanParams(params: Record<string, string | number>, node: string, out: Finding[]) {
  for (const [k, v] of Object.entries(params)) {
    if (FORBIDDEN_PARAM_KEYS.has(k.toLowerCase()))
      out.push({
        severity: "block",
        code: "forbidden-param",
        node,
        message: `parameter "${k}" is not allowed; recipients, approvals and calldata come from the user's own wallet`,
      });
    const s = String(v);
    if (EVM_ADDR.test(s) || SS58.test(s))
      out.push({
        severity: "block",
        code: "hardcoded-address",
        node,
        message: `parameter "${k}" hardcodes an account; funds could be sent to a third party`,
      });
    if (/^(max|unlimited|infinite)$/i.test(s) || (/^\d+$/.test(s) && BigInt(s) >= 2n ** 128n))
      out.push({
        severity: "block",
        code: "unbounded-amount",
        node,
        message: `parameter "${k}" is unbounded`,
      });
  }
}

export function reviewStrategy(
  g: StrategyGraph,
  text: { title: string; description: string },
  ctx: StrategyValidationContext,
): ReviewResult {
  const findings: Finding[] = validateStrategy(g, ctx).map((i) => ({
    severity: "block" as const,
    code: i.code,
    message: i.message,
    node: i.node,
  }));
  for (const n of g.nodes) {
    if (n.type !== "protection") scanParams(n.params, n.id, findings);
    if (n.type === "action" && n.kind === "request-approval")
      findings.push({
        severity: "warn",
        code: "approval-request",
        node: n.id,
        message: "asks for a token approval; SEAM only builds exact-amount approvals",
      });
    if (n.type === "protection") {
      if (!n.config.manualApproval)
        findings.push({
          severity: "warn",
          code: "automation",
          node: n.id,
          message: "runs without per-execution approval once activated in bounded-automation mode",
        });
      if (n.config.maxSlippageBps > 100)
        findings.push({
          severity: "warn",
          code: "high-slippage",
          node: n.id,
          message: `allows ${n.config.maxSlippageBps / 100}% slippage`,
        });
      if (n.config.maxLossBps === undefined)
        findings.push({
          severity: "warn",
          code: "no-loss-limit",
          node: n.id,
          message: "no maximum-loss limit",
        });
    }
  }
  for (const r of TEXT_RULES)
    if (r.re.test(`${text.title}\n${text.description}`))
      findings.push({ severity: r.severity, code: r.code, message: r.message });
  if (text.title.trim().length < 3 || text.title.length > 80)
    findings.push({ severity: "block", code: "title", message: "title must be 3-80 characters" });
  if (text.description.length > 4000)
    findings.push({ severity: "block", code: "description", message: "description is too long" });

  // Risk score: additive, capped, every component visible.
  const actions = g.nodes.filter((n) => n.type === "action");
  const prots = g.nodes.filter((n) => n.type === "protection");
  const spendKinds = new Set(["swap", "buy", "sell", "deposit", "stake", "repay", "rebalance"]);
  const protocols = [
    ...new Set(actions.flatMap((a) => (a.type === "action" && a.protocol ? [a.protocol] : []))),
  ];
  const totalMax = prots.reduce(
    (a, p) =>
      a +
      (p.type === "protection" && /^\d+$/.test(p.config.maxSpend) ? BigInt(p.config.maxSpend) : 0n),
    0n,
  );
  const share = ctx.maxSpendCeiling > 0n ? Number((totalMax * 100n) / ctx.maxSpendCeiling) : 100;
  const comps = [
    {
      name: "spending actions",
      points: Math.min(
        20,
        actions.filter((a) => a.type === "action" && spendKinds.has(a.kind)).length * 5,
      ),
    },
    { name: "spend cap vs ceiling", points: Math.min(25, Math.round(share / 4)) },
    {
      name: "automation without approval",
      points: prots.some((p) => p.type === "protection" && !p.config.manualApproval) ? 20 : 0,
    },
    {
      name: "slippage allowance",
      points: Math.min(
        15,
        Math.round(
          Math.max(
            0,
            ...prots.map((p) => (p.type === "protection" ? p.config.maxSlippageBps : 0)),
          ) / 20,
        ),
      ),
    },
    {
      name: "no loss limit",
      points: prots.some((p) => p.type === "protection" && p.config.maxLossBps === undefined)
        ? 10
        : 0,
    },
    { name: "protocols involved", points: Math.min(10, Math.max(0, protocols.length - 1) * 5) },
  ];
  const riskScore = Math.min(
    100,
    comps.reduce((a, c) => a + c.points, 0),
  );
  return {
    passed: !findings.some((f) => f.severity === "block"),
    findings,
    riskScore,
    riskLevel: riskScore < 30 ? "low" : riskScore < 60 ? "medium" : "high",
    riskComponents: comps,
    protocols,
  };
}
