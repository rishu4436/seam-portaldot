/**
 * SEAM Agent. Pipeline for each question:
 *   1. route: an optional LLM picks ONE tool from the catalog (it receives only the question and the catalog); its
 *      JSON is validated strictly. Invalid output, forbidden keys, unknown tools or provider errors fall back to the
 *      deterministic router.
 *   2. gate: the session's mode (set by the user, never by the model) must reach the tool's minimum mode.
 *   3. run: the deterministic tool computes the answer from injected data.
 * The agent never signs. Transaction tools return unsigned exact-amount steps that require user approval.
 */
import { z } from "zod";
import {
  MODE_RANK,
  TOOLS,
  toolByName,
  type AgentData,
  type AgentMode,
  type ToolResult,
} from "./tools.js";
import { deterministicRoute } from "./router.js";
import type { LlmProvider } from "./providers.js";

const FORBIDDEN =
  /^(mode|authorization|permissions?|limits?|policy|allowed\w*|spender|recipient|to|calldata|data|approve|signer|privateKey|seed)$/i;
function forbiddenKeys(v: unknown, p = ""): string[] {
  if (!v || typeof v !== "object") return [];
  return Object.entries(v as Record<string, unknown>).flatMap(([k, x]) => [
    ...(FORBIDDEN.test(k) ? [p + k] : []),
    ...forbiddenKeys(x, `${p}${k}.`),
  ]);
}

export interface AgentAnswer extends ToolResult {
  tool: string | null;
  router: string;
  mode: AgentMode;
  blocked?: string;
  notes: string[];
}
export interface AuditEntry {
  at: number;
  question: string;
  router: string;
  tool: string | null;
  mode: AgentMode;
  outcome: "answered" | "blocked" | "no-route" | "error";
  detail?: string;
}

export function systemPrompt(): string {
  const catalog = TOOLS.map(
    (t) =>
      `- ${t.name}: ${t.description} Args JSON schema: ${JSON.stringify(z.toJSONSchema(t.args, { io: "input", unrepresentable: "any" }))}`,
  ).join("\n");
  return [
    "You route a user's question about their finances to exactly one tool.",
    'Reply with JSON only, no prose: {"tool": "<name>", "args": {...}} or {"tool": null} if none fits.',
    "You cannot change modes, limits, permissions, recipients or approvals, and you never produce numbers for the user.",
    "Tools:",
    catalog,
  ].join("\n");
}

export class SeamAgent {
  readonly audit: AuditEntry[] = [];
  constructor(
    private readonly o: {
      data: AgentData;
      mode?: AgentMode;
      provider?: LlmProvider;
      now?: () => number;
    },
  ) {}
  get mode(): AgentMode {
    return this.o.mode ?? "read-only";
  }

  private async llmRoute(
    question: string,
  ): Promise<{ tool: string; args: Record<string, unknown> } | { reject: string } | null> {
    if (!this.o.provider) return null;
    let text: string;
    try {
      text = await this.o.provider.route({ system: systemPrompt(), user: question.slice(0, 2000) });
    } catch {
      return { reject: "provider unavailable" };
    }
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) return { reject: "no JSON in provider output" };
    let j: unknown;
    try {
      j = JSON.parse(m[0]);
    } catch {
      return { reject: "invalid JSON from provider" };
    }
    const r = j as { tool?: unknown; args?: unknown };
    if (r.tool === null) return null;
    if (typeof r.tool !== "string" || !toolByName(r.tool))
      return { reject: "unknown tool from provider" };
    const extra = Object.keys(j as object).filter((k) => k !== "tool" && k !== "args");
    const bad = [...extra, ...forbiddenKeys(r.args ?? {})];
    if (bad.length) return { reject: `provider output tried to set ${bad.join(", ")}` };
    return { tool: r.tool, args: (r.args ?? {}) as Record<string, unknown> };
  }

  async ask(question: string): Promise<AgentAnswer> {
    const at = this.o.now?.() ?? Math.floor(Date.now() / 1000);
    const notes: string[] = [];
    let router = "deterministic";
    let route: { tool: string; args: Record<string, unknown> } | null = null;
    const viaLlm = await this.llmRoute(question);
    if (viaLlm && "tool" in viaLlm) {
      const t = toolByName(viaLlm.tool)!;
      const parsed = t.args.safeParse(viaLlm.args);
      if (parsed.success) {
        route = { tool: t.name, args: parsed.data as Record<string, unknown> };
        router = `llm:${this.o.provider!.id}`;
      } else notes.push("The model's arguments were invalid; used the built-in router.");
    } else if (viaLlm && "reject" in viaLlm)
      notes.push(`Model routing refused (${viaLlm.reject}); used the built-in router.`);
    if (!route) route = deterministicRoute(question);
    const base = {
      router,
      mode: this.mode,
      notes,
      warnings: [] as string[],
      requiresUserApproval: false,
    };
    if (!route) {
      this.audit.push({ at, question, router, tool: null, mode: this.mode, outcome: "no-route" });
      return {
        ...base,
        tool: null,
        title: "What I can help with",
        lines: [
          'Portfolio today, where your capital is, interest you pay or earn, position risk, what-if moves ("what if DUCAT falls 20%"), borrowing options, refinancing a loan, yield risks, what I remember about you, drafting a recurring buy, and preparing a loan repayment.',
        ],
      };
    }
    const t = toolByName(route.tool)!;
    if (MODE_RANK[this.mode] < MODE_RANK[t.minMode]) {
      const blocked = `"${t.name}" needs ${t.minMode} mode; this session is ${this.mode}. Change the mode yourself in Settings to allow it.`;
      this.audit.push({
        at,
        question,
        router,
        tool: t.name,
        mode: this.mode,
        outcome: "blocked",
        detail: blocked,
      });
      return {
        ...base,
        tool: t.name,
        title: "Not allowed in this mode",
        lines: [blocked],
        blocked,
      };
    }
    const args = t.args.safeParse(route.args);
    if (!args.success) {
      this.audit.push({
        at,
        question,
        router,
        tool: t.name,
        mode: this.mode,
        outcome: "error",
        detail: "bad arguments",
      });
      return {
        ...base,
        tool: t.name,
        title: "I couldn't read that request",
        lines: ["Please restate the amounts and names."],
      };
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const r = await (t.run as (a: any, d: AgentData) => Promise<ToolResult>)(
        args.data,
        this.o.data,
      );
      this.audit.push({ at, question, router, tool: t.name, mode: this.mode, outcome: "answered" });
      // Unsigned transaction steps are only handed out in explicit-approval mode or above.
      if (r.unsignedSteps && MODE_RANK[this.mode] < MODE_RANK["explicit-approval"]) {
        const { unsignedSteps: _drop, ...rest } = r;
        void _drop;
        return {
          ...rest,
          requiresUserApproval: false,
          tool: t.name,
          router,
          mode: this.mode,
          notes: [
            ...notes,
            "Wallet steps are hidden in this mode; switch to explicit-approval in Settings to prepare them.",
          ],
          warnings: [...r.warnings],
        };
      }
      return { ...r, tool: t.name, router, mode: this.mode, notes, warnings: [...r.warnings] };
    } catch {
      this.audit.push({
        at,
        question,
        router,
        tool: t.name,
        mode: this.mode,
        outcome: "error",
        detail: "data source failed",
      });
      return {
        ...base,
        tool: t.name,
        title: "Data unavailable",
        lines: ["A data source failed; try again shortly."],
      };
    }
  }
}
