/**
 * Deterministic agent tools. Every figure an answer shows is computed here from injected data; nothing is generated
 * by a model. Tools have a minimum authorization mode, and tools that prepare transactions only return UNSIGNED,
 * exact-amount steps that the user must approve in their wallet.
 */
import { z } from "zod";
import { formatUnits, parseUnits } from "@seam/finance";
import { compareCreditRefinancing, creditCalldata, type LoanView } from "@seam/credit";
import {
  validateStrategy,
  type StrategyGraph,
  type StrategyValidationContext,
} from "@seam/intents";
import type { Preferences } from "./memory.js";
import type { NewsProvider } from "./news.js";

export type AgentMode = "read-only" | "planning" | "explicit-approval" | "bounded-automation";
export const MODE_RANK: Record<AgentMode, number> = {
  "read-only": 0,
  planning: 1,
  "explicit-approval": 2,
  "bounded-automation": 3,
};

export interface Holding {
  asset: string;
  /** Display symbol from chain metadata: untrusted text, shown escaped, never sent to a model. */
  symbol: string;
  decimals: number;
  amount: bigint;
  /** Value in the snapshot's value unit, or null if no reliable price. */
  value: bigint | null;
  change24hBps?: number | null;
}
export interface PortfolioSnapshot {
  valueUnit: string;
  valueDecimals: number;
  holdings: Holding[];
  asOf: number;
  source: string;
}
export interface AgentData {
  portfolio?: () => Promise<PortfolioSnapshot>;
  /** The user's SEAM P2P credit loans. */
  loans?: () => Promise<LoanView[]>;
  /** Open credit offers and requests on the market. */
  creditMarket?: () => Promise<LoanView[]>;
  account?: { evmAddress?: `0x${string}` };
  /** The user's balance of an ERC-20 / assets-precompile token (base units). */
  tokenBalance?: (token: `0x${string}`) => Promise<bigint>;
  credit?: {
    contract: `0x${string}`;
    tokenSymbols?: Record<string, string>;
    tokenDecimals?: Record<string, number>;
  };
  strategyValidation?: StrategyValidationContext;
  /** User-written preferences (read-only to the agent). */
  preferences?: () => Promise<Preferences>;
  /** Optional news source; absent = no news (fail closed). */
  news?: NewsProvider;
  now?: () => number;
}

export interface UnsignedStep {
  what: string;
  to: `0x${string}`;
  data: `0x${string}`;
}
export interface ToolResult {
  title: string;
  lines: string[];
  warnings: string[];
  data?: unknown;
  unsignedSteps?: UnsignedStep[];
  draftStrategy?: StrategyGraph;
  requiresUserApproval: boolean;
  unavailable?: string;
}

const symbolSafe = (s: string) => s.replace(/[^\p{L}\p{N} ._-]/gu, "").slice(0, 16) || "?";
const lower = (a?: string | null) => (a ?? "").toLowerCase();
const tokenSym = (d: AgentData, t: string) =>
  symbolSafe(d.credit?.tokenSymbols?.[lower(t)] ?? `asset ${t.slice(0, 10)}`);
const tokenDec = (d: AgentData, t: string) => d.credit?.tokenDecimals?.[lower(t)] ?? 0;
const pct = (bps: number) => `${(bps / 100).toFixed(2)}%`;
const none = (title: string, what: string): ToolResult => ({
  title,
  lines: [`${what} is not connected, so I can't answer this from data.`],
  warnings: [],
  requiresUserApproval: false,
  unavailable: what,
});

interface Tool<A extends z.ZodType> {
  name: string;
  description: string;
  args: A;
  minMode: AgentMode;
  run: (args: z.infer<A>, d: AgentData) => Promise<ToolResult>;
}
const tool = <A extends z.ZodType>(t: Tool<A>) => t;

const decimalStr = z.string().regex(/^\d{1,30}(\.\d{1,18})?$/);
const sym = z.string().regex(/^[A-Za-z0-9._-]{1,16}$/);

export const TOOLS = [
  tool({
    name: "portfolio_summary",
    description: "Summarize the portfolio today: total value, 24h changes per holding.",
    args: z.object({}).strict(),
    minMode: "read-only",
    async run(_a, d) {
      if (!d.portfolio) return none("Portfolio today", "Portfolio data");
      const p = await d.portfolio();
      const total = p.holdings.reduce((a, h) => a + (h.value ?? 0n), 0n);
      const lines = [
        `Total value: ${formatUnits(total, p.valueDecimals)} ${p.valueUnit} (as of ${new Date(p.asOf * 1000).toISOString()}, ${p.source}).`,
      ];
      for (const h of p.holdings)
        lines.push(
          `${symbolSafe(h.symbol)}: ${formatUnits(h.amount, h.decimals)}${h.value !== null ? ` = ${formatUnits(h.value, p.valueDecimals)} ${p.valueUnit}` : " (no reliable price)"}${typeof h.change24hBps === "number" ? `, 24h ${h.change24hBps >= 0 ? "+" : ""}${pct(h.change24hBps)}` : ""}`,
        );
      const unpriced = p.holdings.filter((h) => h.value === null).length;
      return {
        title: "Portfolio today",
        lines,
        warnings: unpriced
          ? [`${unpriced} holding(s) have no reliable price and are excluded from the total.`]
          : [],
        data: p,
        requiresUserApproval: false,
      };
    },
  }),
  tool({
    name: "capital_allocation",
    description: "Where is my capital: allocation by holding, as a share of priced value.",
    args: z.object({}).strict(),
    minMode: "read-only",
    async run(_a, d) {
      if (!d.portfolio) return none("Where your capital is", "Portfolio data");
      const p = await d.portfolio();
      const total = p.holdings.reduce((a, h) => a + (h.value ?? 0n), 0n);
      const lines = p.holdings
        .filter((h) => h.value !== null)
        .sort((a, b) => (b.value! > a.value! ? 1 : b.value! < a.value! ? -1 : 0))
        .map(
          (h) =>
            `${symbolSafe(h.symbol)}: ${total > 0n ? pct(Number((h.value! * 10_000n) / total)) : "0.00%"} (${formatUnits(h.value!, p.valueDecimals)} ${p.valueUnit})`,
        );
      let loansLine: string | null = null;
      if (d.loans && d.account?.evmAddress) {
        const me = lower(d.account.evmAddress);
        const locked = (await d.loans()).filter(
          (l) => l.state === "active" && lower(l.borrower) === me,
        );
        if (locked.length)
          loansLine = `${locked.length} active loan(s) hold your collateral in the SEAM credit contract.`;
      }
      return {
        title: "Where your capital is",
        lines: loansLine ? [...lines, loansLine] : lines,
        warnings: [],
        requiresUserApproval: false,
      };
    },
  }),
  tool({
    name: "interest_summary",
    description:
      "How much interest am I paying (as borrower) and receiving (as lender) on SEAM credit loans.",
    args: z.object({}).strict(),
    minMode: "read-only",
    async run(_a, d) {
      if (!d.loans || !d.account?.evmAddress) return none("Interest", "Credit loan data");
      const me = lower(d.account.evmAddress);
      const active = (await d.loans()).filter((l) => l.state === "active");
      const lines: string[] = [];
      for (const l of active) {
        const role =
          lower(l.borrower) === me ? "paying" : lower(l.lender) === me ? "receiving" : null;
        if (!role) continue;
        const s = tokenSym(d, l.principalToken);
        const dec = tokenDec(d, l.principalToken);
        lines.push(
          `Loan ${l.id}: ${role} ${formatUnits(l.interest, dec)} ${s} interest on ${formatUnits(l.principal, dec)} ${s}${l.aprBps !== null ? ` (${pct(Number(l.aprBps))} APR)` : ""}; outstanding ${formatUnits(l.outstanding, dec)} ${s}.`,
        );
      }
      return {
        title: "Interest",
        lines: lines.length ? lines : ["You have no active SEAM credit loans."],
        warnings: ["Interest is fixed per loan; it is due in full even if you repay early."],
        requiresUserApproval: false,
      };
    },
  }),
  tool({
    name: "position_risk",
    description:
      "Which positions are at elevated risk (credit loans near or past maturity, default risk).",
    args: z.object({}).strict(),
    minMode: "read-only",
    async run(_a, d) {
      if (!d.loans || !d.account?.evmAddress) return none("Position risk", "Credit loan data");
      const me = lower(d.account.evmAddress);
      const lines: string[] = [];
      for (const l of (await d.loans()).filter(
        (x) => x.state === "active" && lower(x.borrower) === me,
      )) {
        const level =
          l.phase === "claimable-default"
            ? "CRITICAL"
            : l.phase === "in-grace"
              ? "HIGH"
              : (l.secondsToMaturity ?? 0n) < 86_400n
                ? "ELEVATED"
                : "normal";
        const when =
          l.phase === "claimable-default"
            ? "the lender can claim your collateral now"
            : l.phase === "in-grace"
              ? `in grace; the lender can claim at ${new Date(Number(l.claimableAt) * 1000).toISOString()}`
              : `matures in ${Number(l.secondsToMaturity) / 3600 < 48 ? `${(Number(l.secondsToMaturity) / 3600).toFixed(1)} h` : `${Math.floor(Number(l.secondsToMaturity) / 86_400)} days`}`;
        lines.push(
          `Loan ${l.id}: ${level}; ${when}; outstanding ${formatUnits(l.outstanding, tokenDec(d, l.principalToken))} ${tokenSym(d, l.principalToken)}.`,
        );
      }
      return {
        title: "Position risk",
        lines: lines.length ? lines : ["No active loans where you are the borrower."],
        warnings: [
          "SEAM P2P loans have no price liquidation; the risk is losing all collateral if not repaid by maturity + grace.",
        ],
        requiresUserApproval: false,
      };
    },
  }),
  tool({
    name: "stress_test",
    description:
      "What if an asset falls (or rises) by a percentage: portfolio value before and after.",
    args: z.object({ symbol: sym, changePct: z.number().min(-100).max(1000) }).strict(),
    minMode: "read-only",
    async run(a, d) {
      if (!d.portfolio) return none("Stress test", "Portfolio data");
      const p = await d.portfolio();
      const total = p.holdings.reduce((x, h) => x + (h.value ?? 0n), 0n);
      const hit = p.holdings.filter(
        (h) => symbolSafe(h.symbol).toLowerCase() === a.symbol.toLowerCase(),
      );
      if (!hit.length)
        return {
          title: "Stress test",
          lines: [
            `You hold no ${a.symbol}; a ${a.changePct}% move would not change your portfolio directly.`,
          ],
          warnings: [],
          requiresUserApproval: false,
        };
      const bp = BigInt(Math.round(a.changePct * 100));
      const delta = hit.reduce((x, h) => x + ((h.value ?? 0n) * bp) / 10_000n, 0n);
      const after = total + delta;
      return {
        title: `Stress test: ${a.symbol} ${a.changePct >= 0 ? "+" : ""}${a.changePct}%`,
        lines: [
          `Portfolio now: ${formatUnits(total, p.valueDecimals)} ${p.valueUnit}.`,
          `After the move: ${formatUnits(after < 0n ? 0n : after, p.valueDecimals)} ${p.valueUnit} (${delta >= 0n ? "+" : "-"}${formatUnits(delta < 0n ? -delta : delta, p.valueDecimals)}).`,
        ],
        warnings: [
          "Only direct exposure is modelled; correlated assets, LP impermanent loss and loan defaults are not.",
          ...(hit.some((h) => h.value === null)
            ? ["Some holdings have no price and are excluded."]
            : []),
        ],
        requiresUserApproval: false,
      };
    },
  }),
  tool({
    name: "compare_borrowing",
    description: "Compare open SEAM credit offers by APR, size, collateral and term.",
    args: z.object({}).strict(),
    minMode: "read-only",
    async run(_a, d) {
      if (!d.creditMarket) return none("Borrowing options", "Credit market data");
      const offers = (await d.creditMarket())
        .filter((l) => l.kind === "offer" && l.phase === "open")
        .sort((x, y) => Number((x.aprBps ?? 0n) - (y.aprBps ?? 0n)));
      const maxApr = (await d.preferences?.())?.maxBorrowAprBps;
      const lines = offers.slice(0, 10).map((l) => {
        const over =
          maxApr !== undefined && l.aprBps !== null && l.aprBps > BigInt(maxApr)
            ? ` Above your ${pct(maxApr)} limit.`
            : "";
        return `Offer ${l.id}: borrow ${formatUnits(l.principal, tokenDec(d, l.principalToken))} ${tokenSym(d, l.principalToken)} for ${formatUnits(l.interest, tokenDec(d, l.principalToken))} interest (${l.aprBps !== null ? pct(Number(l.aprBps)) : "?"} APR), collateral ${formatUnits(l.collateral, tokenDec(d, l.collateralToken))} ${tokenSym(d, l.collateralToken)}.${over}`;
      });
      return {
        title: "Borrowing options",
        lines: lines.length ? lines : ["There are no open credit offers right now."],
        warnings: [
          "Ranked by APR only. Check the collateral and the term: there is no liquidation, but missing maturity forfeits all collateral.",
        ],
        requiresUserApproval: false,
        data: offers,
      };
    },
  }),
  tool({
    name: "explain_yield_risks",
    description: "Explain the risks of earning yield (LP, lending, staking).",
    args: z.object({}).strict(),
    minMode: "read-only",
    async run() {
      return {
        title: "Yield risks",
        lines: [
          "Liquidity pools: impermanent loss when prices diverge; fee income varies with volume and can be lower than the loss.",
          "Lending: the borrower may default; on SEAM P2P credit the lender then receives the collateral, which may be worth less than the loan.",
          "Smart-contract risk: bugs or upgrades can lose funds; SEAM contracts on testnet are not audited.",
          "Displayed APR/APY is historical or quoted, not guaranteed; it can change at any time.",
        ],
        warnings: [],
        requiresUserApproval: false,
      };
    },
  }),
  tool({
    name: "asset_move",
    description:
      "Why did an asset decline or rise: the measured change plus dated headlines if a news source is connected; no speculation.",
    args: z.object({ symbol: sym }).strict(),
    minMode: "read-only",
    async run(a, d) {
      if (!d.portfolio && !d.news) return none(`${a.symbol} move`, "Market data");
      const h = d.portfolio
        ? (await d.portfolio()).holdings.find(
            (x) => symbolSafe(x.symbol).toLowerCase() === a.symbol.toLowerCase(),
          )
        : undefined;
      const ch = h?.change24hBps;
      const lines = [
        typeof ch === "number"
          ? `${a.symbol} changed ${ch >= 0 ? "+" : ""}${pct(ch)} over 24 hours.`
          : `I have no 24-hour price change for ${a.symbol}.`,
      ];
      const warnings: string[] = [];
      let news: unknown;
      if (!d.news)
        lines.push("No verified news source is connected, so I won't guess at the cause.");
      else {
        const nowS = Math.floor((d.now?.() ?? Date.now()) / 1000);
        try {
          const items = await d.news.headlines(a.symbol, { sinceSec: nowS - 86_400, limit: 5 });
          news = items;
          if (!items.length)
            lines.push(`${d.news.label} has no ${a.symbol} headlines from the last 24 hours.`);
          else {
            lines.push(`Headlines from the last 24 hours (${d.news.label}):`);
            for (const n of items)
              lines.push(
                `"${n.title}" (${n.source}, ${new Date(n.publishedAt * 1000).toISOString().slice(0, 16)}Z)`,
              );
            warnings.push(
              "Headlines are third-party text, shown as published. They may be unrelated to the move, and SEAM does not claim any of them caused it.",
            );
          }
        } catch {
          lines.push("The news source could not be reached, so I won't guess at the cause.");
        }
      }
      return {
        title: `${a.symbol} move`,
        lines,
        warnings,
        ...(news ? { data: { news } } : {}),
        requiresUserApproval: false,
      };
    },
  }),
  tool({
    name: "show_memory",
    description:
      "What SEAM remembers about the user: their saved preferences. Read-only; the user edits them in Settings.",
    args: z.object({}).strict(),
    minMode: "read-only",
    async run(_a, d) {
      if (!d.preferences) return none("What I remember", "Memory");
      const p = await d.preferences();
      const lines: string[] = [];
      if (p.riskTolerance) lines.push(`Risk tolerance: ${p.riskTolerance}.`);
      if (p.maxBorrowAprBps !== undefined)
        lines.push(`Borrowing APR limit: ${pct(p.maxBorrowAprBps)}.`);
      if (p.maxRefinanceAprBps !== undefined)
        lines.push(`Refinancing APR limit: ${pct(p.maxRefinanceAprBps)}.`);
      if (p.watchlist?.length) lines.push(`Watchlist: ${p.watchlist.map(symbolSafe).join(", ")}.`);
      if (p.note) lines.push("You saved a note (shown in Settings).");
      return {
        title: "What I remember",
        lines: lines.length ? lines : ["Nothing. You haven't saved any preferences."],
        warnings: ["Only you can change or delete these, in Settings. I never write to memory."],
        data: p,
        requiresUserApproval: false,
      };
    },
  }),
  tool({
    name: "create_recurring_strategy",
    description:
      "Draft a recurring buy (DCA) strategy: amount per buy, interval, total cap. Draft only, not activated.",
    args: z
      .object({
        buySymbol: sym,
        amount: decimalStr,
        everySeconds: z.number().int().min(300).max(31_536_000),
        totalCap: decimalStr,
        quoteDecimals: z.number().int().min(0).max(30).default(14),
      })
      .strict(),
    minMode: "planning",
    async run(a, d) {
      const per = parseUnits(a.amount, a.quoteDecimals);
      const cap = parseUnits(a.totalCap, a.quoteDecimals);
      if (per <= 0n || cap < per)
        return {
          title: "Recurring strategy",
          lines: ["The cap must be at least one buy, and the amount must be positive."],
          warnings: [],
          requiresUserApproval: false,
        };
      const g: StrategyGraph = {
        id: `dca-${a.buySymbol.toLowerCase()}`,
        version: 1,
        nodes: [
          {
            id: "every",
            type: "trigger",
            kind: "interval",
            params: { everySeconds: a.everySeconds },
          },
          {
            id: "limits",
            type: "protection",
            config: {
              maxSpend: cap.toString(),
              maxLossBps: 2000,
              maxSlippageBps: 100,
              dailyLimit: Math.max(1, Math.min(96, Math.floor(86_400 / a.everySeconds))),
              cooldownSeconds: Math.min(a.everySeconds, 86_400),
              manualApproval: true,
            },
          },
          {
            id: "buy",
            type: "action",
            kind: "buy",
            protocol: "portaldot-native-dex",
            params: { quoteAmount: per.toString(), asset: a.buySymbol },
          },
        ],
        edges: [
          { from: "every", to: "limits" },
          { from: "limits", to: "buy" },
        ],
      };
      const issues = d.strategyValidation ? validateStrategy(g, d.strategyValidation) : [];
      return {
        title: "Recurring strategy (draft)",
        lines: [
          `Buy ${a.buySymbol} for ${a.amount} every ${a.everySeconds >= 86_400 ? `${a.everySeconds / 86_400} day(s)` : `${a.everySeconds / 3600} hour(s)`}, at most ${a.totalCap} in total, max slippage 1%, each buy needs your approval.`,
          issues.length
            ? `Validation issues: ${issues.map((i) => i.code).join(", ")}.`
            : "The draft passes validation. Review it in Strategies, backtest it, then activate it with your own limits.",
        ],
        warnings: ["Draft only: nothing is scheduled or signed until you activate it."],
        draftStrategy: g,
        requiresUserApproval: true,
      };
    },
  }),
  tool({
    name: "compare_refinancing",
    description:
      "Compare refinancing a SEAM credit loan with open offers: what a later maturity costs, cash and collateral needed, unsigned steps.",
    args: z.object({ loanId: z.number().int().min(1) }).strict(),
    minMode: "planning",
    async run(a, d) {
      if (!d.loans || !d.creditMarket || !d.account?.evmAddress || !d.credit)
        return none("Refinancing", "Credit loan data");
      const me = d.account.evmAddress;
      const l = (await d.loans()).find((x) => x.id === BigInt(a.loanId));
      if (!l || lower(l.borrower) !== lower(me) || l.state !== "active")
        return {
          title: "Refinancing",
          lines: [`Loan ${a.loanId} is not an active loan of yours as borrower.`],
          warnings: [],
          requiresUserApproval: false,
        };
      const offers = (await d.creditMarket()).filter((o) => o.kind === "offer");
      let balances: { principal?: bigint; collateral?: Record<string, bigint> } | undefined;
      if (d.tokenBalance) {
        balances = { principal: await d.tokenBalance(l.principalToken), collateral: {} };
        for (const t of new Set(offers.map((o) => lower(o.collateralToken))))
          balances.collateral![t] = await d.tokenBalance(t as `0x${string}`);
      }
      const nowSec = BigInt(Math.floor((d.now?.() ?? Date.now()) / 1000));
      const prefs = await d.preferences?.();
      const r = compareCreditRefinancing({
        loan: l,
        borrower: me,
        offers,
        creditContract: d.credit.contract,
        nowSec,
        ...(balances ? { balances } : {}),
        ...(prefs?.maxRefinanceAprBps !== undefined
          ? { maxExtensionAprBps: BigInt(prefs.maxRefinanceAprBps) }
          : {}),
      });
      const dec = tokenDec(d, l.principalToken);
      const s = tokenSym(d, l.principalToken);
      const days = (x: bigint) => (Number(x) / 86_400).toFixed(1);
      const lines = [
        `Loan ${l.id}: ${formatUnits(l.outstanding, dec)} ${s} outstanding${l.secondsToMaturity !== null ? `, due in ${days(l.secondsToMaturity)} days` : ""}.`,
        ...r.options
          .slice(0, 5)
          .map(
            (o) =>
              `Offer ${o.offerId}: ${o.feasible ? "possible" : "not possible"}. ${formatUnits(o.newPrincipal, dec)} ${s} + ${formatUnits(o.newInterest, dec)} interest, ` +
              `${o.extensionSeconds > 0n ? `${days(o.extensionSeconds)} more days` : "no extra time"}` +
              `${o.extensionAprBps !== null ? ` at ${pct(Number(o.extensionAprBps))} APR for the extra time` : ""}` +
              `${o.cashShortfall > 0n ? `; add ${formatUnits(o.cashShortfall, dec)} ${s} of your own` : ""}` +
              `; post ${formatUnits(o.collateralNeeded, tokenDec(d, o.collateralToken))} ${tokenSym(d, o.collateralToken)} collateral` +
              `${o.reasons.length ? ` (${o.reasons.join("; ")})` : ""}.`,
          ),
      ];
      if (!r.options.length) lines.push("There are no open credit offers to refinance with.");
      const best = r.options.find((o) => o.recommend);
      return {
        title: `Refinancing loan ${l.id}`,
        lines,
        warnings: r.notes,
        data: r,
        ...(best?.steps ? { unsignedSteps: best.steps } : {}),
        requiresUserApproval: Boolean(best?.steps),
      };
    },
  }),
  tool({
    name: "prepare_repayment",
    description:
      "Prepare repaying a SEAM credit loan (full or a partial amount): exact approval + repay, unsigned.",
    args: z
      .object({
        loanId: z.number().int().min(1),
        amount: z.union([z.literal("full"), decimalStr]).default("full"),
      })
      .strict(),
    minMode: "explicit-approval",
    async run(a, d) {
      if (!d.loans || !d.account?.evmAddress || !d.credit)
        return none("Repayment", "Credit loan data");
      const l = (await d.loans()).find((x) => x.id === BigInt(a.loanId));
      const me = lower(d.account.evmAddress);
      if (!l || lower(l.borrower) !== me)
        return {
          title: "Repayment",
          lines: [`Loan ${a.loanId} is not one of your loans as borrower.`],
          warnings: [],
          requiresUserApproval: false,
        };
      if (l.state !== "active")
        return {
          title: "Repayment",
          lines: [`Loan ${a.loanId} is ${l.state}; there is nothing to repay.`],
          warnings: [],
          requiresUserApproval: false,
        };
      const dec = tokenDec(d, l.principalToken);
      const amt = a.amount === "full" ? l.outstanding : parseUnits(a.amount, dec);
      if (amt <= 0n || amt > l.outstanding)
        return {
          title: "Repayment",
          lines: [
            `Amount must be between one base unit and the outstanding ${formatUnits(l.outstanding, dec)}.`,
          ],
          warnings: [],
          requiresUserApproval: false,
        };
      const s = tokenSym(d, l.principalToken);
      return {
        title: `Repayment of loan ${l.id}`,
        lines: [
          `Repay ${formatUnits(amt, dec)} ${s} of ${formatUnits(l.outstanding, dec)} outstanding${amt === l.outstanding ? "; this closes the loan and returns your collateral" : ""}.`,
          "Two wallet steps: approve exactly this amount to the credit contract, then repay.",
        ],
        warnings: [
          ...(l.phase === "claimable-default"
            ? ["The lender can already claim your collateral; repay immediately or it may be gone."]
            : []),
          ...(amt < l.outstanding
            ? ["A partial repayment is not refunded if the loan later defaults."]
            : []),
        ],
        unsignedSteps: [
          {
            what: `approve ${formatUnits(amt, dec)} ${s}`,
            to: l.principalToken,
            data: creditCalldata.approve(d.credit.contract, amt),
          },
          {
            what: `repay loan ${l.id}`,
            to: d.credit.contract,
            data: creditCalldata.repay(l.id, amt),
          },
        ],
        requiresUserApproval: true,
      };
    },
  }),
] as const;

export type ToolName = (typeof TOOLS)[number]["name"];
export const toolByName = (n: string) => TOOLS.find((t) => t.name === n);
