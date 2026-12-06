// Typed client for the SEAM API (services/api). Bearer token kept in sessionStorage only; the API never signs.
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export type Json = Record<string, unknown>;
export type AgentMode = "read-only" | "planning" | "explicit-approval";

export interface UnsignedStep {
  what: string;
  to: string;
  data: string;
}
export interface AgentAnswer {
  tool: string | null;
  title: string;
  lines: string[];
  warnings: string[];
  notes: string[];
  blocked?: string;
  unavailable?: string;
  unsignedSteps?: UnsignedStep[];
  requiresUserApproval: boolean;
  router: string;
  mode: string;
}
export interface LoanView {
  id: string;
  kind: "request" | "offer";
  state: string;
  phase: string;
  borrower: string | null;
  lender: string | null;
  principalToken: string;
  collateralToken: string;
  principal: string;
  interest: string;
  collateral: string;
  outstanding: string;
  aprBps: string | null;
  maturity: string | null;
  secondsToMaturity: string | null;
  riskNotes: string[];
}
export interface RefinanceOption {
  offerId: string;
  feasible: boolean;
  recommend: boolean;
  reasons: string[];
  newPrincipal: string;
  newInterest: string;
  cashShortfall: string;
  cashSurplus: string;
  collateralNeeded: string;
  collateralToken: string;
  extensionSeconds: string;
  extensionAprBps: string | null;
  steps?: UnsignedStep[];
}
export interface RefinanceComparison {
  loanId: string;
  outstanding: string;
  phase: string;
  options: RefinanceOption[];
  best: string | null;
  atomic: false;
  notes: string[];
}
export interface StrategySummary {
  id: string;
  creator: string;
  title: string;
  objective: string;
  version: number;
  risk?: string;
  score: number;
  trackRecords: Json;
}
export interface BacktestResult {
  totalReturn: number;
  benchmarkReturn: number;
  maxDrawdown: number;
  feesPaid: number;
  fills: unknown[];
  warnings: string[];
}
export interface Preferences {
  riskTolerance?: "low" | "medium" | "high";
  maxBorrowAprBps?: number;
  maxRefinanceAprBps?: number;
  watchlist?: string[];
  note?: string;
}

const TOKEN_KEY = "seam.app.token";
export const session = {
  get: () => sessionStorage.getItem(TOKEN_KEY),
  set: (t: string) => sessionStorage.setItem(TOKEN_KEY, t),
  clear: () => sessionStorage.removeItem(TOKEN_KEY),
};

export function apiBase(): string {
  const fromQuery = new URLSearchParams(location.search).get("api");
  const v = fromQuery ?? (import.meta.env.VITE_SEAM_API_URL as string | undefined) ?? "";
  // Only http(s) bases; anything else falls back to same origin.
  return /^https?:\/\/[^\s/]+(\/.*)?$/.test(v) ? v.replace(/\/$/, "") : "";
}

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const t = session.get();
  const r = await fetch(apiBase() + path, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(t ? { authorization: `Bearer ${t}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let j: Json = {};
  try {
    j = (await r.json()) as Json;
  } catch {
    /* empty or non-JSON body */
  }
  if (!r.ok) {
    if (r.status === 401) session.clear();
    throw new ApiError(
      r.status,
      typeof j.error === "string" ? j.error : "error",
      typeof j.message === "string" ? j.message : `HTTP ${r.status}`,
    );
  }
  return j as T;
}

export const api = {
  challenge: (address: string) =>
    call<{ message: string }>("POST", "/v1/auth/challenge", { address }),
  verify: (message: string, signature: string) =>
    call<{ token: string; address: string }>("POST", "/v1/auth/verify", { message, signature }),
  logout: () => call<Json>("POST", "/v1/auth/logout", {}),
  me: () => call<{ address: string; expiresAt: number }>("GET", "/v1/me"),
  portfolio: (address: string) =>
    call<{ portfolio: Json; label: string }>("GET", `/v1/portfolio/v3/${address}`),
  ask: (question: string, mode: AgentMode) =>
    call<{ answer: AgentAnswer; label: string }>("POST", "/v1/agent/ask", { question, mode }),
  memory: () => call<{ preferences: Preferences; note: string }>("GET", "/v1/agent/memory"),
  saveMemory: (patch: Record<string, unknown>) =>
    call<{ preferences: Preferences }>("POST", "/v1/agent/memory", patch),
  forget: (keys?: string[]) =>
    call<{ preferences: Preferences }>("POST", "/v1/agent/memory/forget", keys ? { keys } : {}),
  strategies: (sort = "transparent") =>
    call<{ strategies: StrategySummary[]; ranking: string }>(
      "GET",
      `/v1/strategies?sort=${encodeURIComponent(sort)}`,
    ),
  strategy: (id: string) =>
    call<{ strategy: Json; trackRecords: Json }>("GET", `/v1/strategies/${id}`),
  backtest: (
    id: string,
    b: {
      version: number;
      datasetId: string;
      initialQuote: number;
      feeBps: number;
      slippageBps: number;
    },
  ) =>
    call<{ backtest: { result: BacktestResult; datasetId: string } }>(
      "POST",
      `/v1/strategies/${id}/backtests`,
      b,
    ),
  creditDeployments: () =>
    call<{ deployments: Json[]; label: string }>("GET", "/v1/credit/deployments"),
  loansOf: (h160: string) =>
    call<{ loans: LoanView[] }>("GET", `/v1/credit/accounts/${h160}/loans`),
  refinance: (id: string) =>
    call<{ comparison: RefinanceComparison; label: string }>(
      "GET",
      `/v1/credit/loans/${id}/refinance`,
    ),
};

/** Base units -> decimal string, exact (no floats). */
export function units(v: string | null | undefined, decimals: number): string {
  if (v == null || !/^-?\d+$/.test(v)) return "—";
  const neg = v.startsWith("-");
  const s = (neg ? v.slice(1) : v).padStart(decimals + 1, "0");
  const i = s.slice(0, s.length - decimals);
  const f = decimals ? s.slice(-decimals).replace(/0+$/, "") : "";
  return `${neg ? "-" : ""}${i}${f ? `.${f}` : ""}`;
}
export const pct = (bps: string | number | null | undefined) =>
  bps == null ? "—" : `${(Number(bps) / 100).toFixed(2)}%`;
