/** Non-AI fallback: maps a question to one tool with regular expressions. Always available, no paid model needed. */
export interface Route {
  tool: string;
  args: Record<string, unknown>;
}

const UNIT_SECONDS: Record<string, number> = {
  minute: 60,
  hour: 3600,
  day: 86_400,
  week: 604_800,
  month: 2_592_000,
};

export function deterministicRoute(q: string): Route | null {
  const s = q.toLowerCase().replace(/\s+/g, " ").trim();
  let m: RegExpMatchArray | null;
  if (
    (m = s.match(
      /what if ([a-z0-9._-]{1,16}) (falls|drops|declines|crashes|rises|gains|jumps) (?:by )?(\d+(?:\.\d+)?) ?%/,
    ))
  ) {
    const down = /falls|drops|declines|crashes/.test(m[2]!);
    return {
      tool: "stress_test",
      args: { symbol: m[1]!.toUpperCase(), changePct: (down ? -1 : 1) * Number(m[3]) },
    };
  }
  if ((m = s.match(/refinanc\w* (?:my )?(?:loan )?#?(\d+)|(?:loan )?#?(\d+).{0,20}refinanc/)))
    return { tool: "compare_refinancing", args: { loanId: Number(m[1] ?? m[2]) } };
  if (
    (m = s.match(
      /(?:prepare|make|do)? ?(?:a )?repay(?:ment)?(?: of| for)? (?:loan )?#?(\d+)(?: with| of)? ?(\d+(?:\.\d+)?)?/,
    ))
  )
    return {
      tool: "prepare_repayment",
      args: { loanId: Number(m[1]), ...(m[2] ? { amount: m[2] } : {}) },
    };
  if (
    (m = s.match(
      /(?:create|set up|make|start).*?buy (\d+(?:\.\d+)?) (?:[a-z0-9._-]+ )?(?:of |worth of )?([a-z0-9._-]{1,16}) every (\d+ )?(minute|hour|day|week|month)s?(?:.*?(?:max|up to|cap(?:ped)? at|total) (\d+(?:\.\d+)?))?/,
    ))
  ) {
    const every = Number(m[3] ?? 1) * UNIT_SECONDS[m[4]!]!;
    return {
      tool: "create_recurring_strategy",
      args: {
        buySymbol: m[2]!.toUpperCase(),
        amount: m[1],
        everySeconds: every,
        totalCap: m[5] ?? String(Number(m[1]) * 10),
      },
    };
  }
  if (
    (m = s.match(
      /why (?:did|is|has) ([a-z0-9._-]{1,16}) (?:decline|drop|fall|go down|down|rise|go up|pump|dump)/,
    ))
  )
    return { tool: "asset_move", args: { symbol: m[1]!.toUpperCase() } };
  if (
    /what do you (remember|know) about me|my (saved )?(preferences|memory)|show (my )?memory/.test(
      s,
    )
  )
    return { tool: "show_memory", args: {} };
  if (/where is my (capital|money)|allocation|what do i (own|hold)/.test(s))
    return { tool: "capital_allocation", args: {} };
  if (/interest/.test(s)) return { tool: "interest_summary", args: {} };
  if (/liquidat|at risk|risky|default|position risk/.test(s))
    return { tool: "position_risk", args: {} };
  if (/compare .*(borrow|loan)|borrowing options|cheapest (loan|borrow)/.test(s))
    return { tool: "compare_borrowing", args: {} };
  if (/yield risk|risks? of (yield|lp|lending|staking)|explain yield/.test(s))
    return { tool: "explain_yield_risks", args: {} };
  if (/what happened|portfolio|how am i doing|my balance/.test(s))
    return { tool: "portfolio_summary", args: {} };
  return null;
}
