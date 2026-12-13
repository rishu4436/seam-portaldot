// Typed client for the SEAM API (services/api). Bearer token kept in memory only (never written to browser storage; a reload signs in again); the API never signs.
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
export interface PaperSessionView {
  id: string;
  label: "paper";
  version: number;
  feed: string;
  mine: boolean;
  startedAt: number;
  stoppedAt: number | null;
  bars: number;
  lastBarAt: number | null;
  result: (BacktestResult & { label: "paper" }) | null;
}
export interface Preferences {
  riskTolerance?: "low" | "medium" | "high";
  maxBorrowAprBps?: number;
  maxRefinanceAprBps?: number;
  watchlist?: string[];
  note?: string;
}

export interface Health {
  ok: boolean;
  chainId: string;
  marketData: "configured" | "not-configured";
  missingProviderKeys: string[];
}
export interface CreditBuildInput {
  chainId: number;
  kind: "request" | "offer";
  principalAssetId: number;
  collateralAssetId: number;
  principal: string;
  interest: string;
  collateral: string;
  durationSec: string;
  gracePeriodSec: string;
  openForSec: string;
}
export interface CreditBuildResult {
  network: string;
  contract: string;
  aprBps: string;
  steps: (UnsignedStep & { storageDepositTpot?: string })[];
  warnings: string[];
  unsigned: true;
}
export interface StressRow {
  name: string;
  before: string;
  after: string;
  [k: string]: unknown;
}

// One in-memory snapshot shared by Overview, Portfolio and Liquidity. Only display reads use this.
// Signing always uses fresh chain data. Limit reuse to 15 seconds from the start of a read.
type Snapshot = { portfolio: Json; label: string };
let snapshot: { path: string; at: number; pending: boolean; result: Promise<Snapshot> } | undefined;
export function clearPortfolio() {
  snapshot = undefined;
}

function portfolio(address: string) {
  const path = "/v1/portfolio/v3/" + encodeURIComponent(address);
  const at = Date.now();
  if (
    snapshot?.path === path &&
    (snapshot.pending || (at >= snapshot.at && at - snapshot.at < 15_000))
  ) {
    return snapshot.result;
  }
  const result = call<Snapshot>("GET", path).then((data) => {
    const p = data?.portfolio;
    if (
      !p ||
      p.address !== address ||
      !Array.isArray(p.holdings) ||
      !Array.isArray(p.lpPositions) ||
      !Array.isArray(p.incomplete)
    ) {
      throw new ApiError(
        502,
        "bad-portfolio",
        "Could not confirm balances for this account. Refresh to try again.",
      );
    }
    return data;
  });
  const entry = { path, at, pending: true, result };
  snapshot = entry;
  result.then(
    ({ portfolio: p }) => {
      entry.pending = false;
      if (snapshot === entry && (p.incomplete as unknown[]).length) clearPortfolio();
    },
    () => {
      if (snapshot === entry) clearPortfolio();
    },
  );
  return result;
}

let token: string | null = null;
export const session = {
  get: () => token,
  set: (t: string) => {
    clearPortfolio();
    token = t;
  },
  clear: () => {
    clearPortfolio();
    token = null;
  },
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
    ...(method === "GET" ? { signal: AbortSignal.timeout(75_000) } : {}),
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(t ? { authorization: `Bearer ${t}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let j: Json = {};
  const isJson = /json/i.test(r.headers.get("content-type") ?? "");
  try {
    j = isJson ? ((await r.json()) as Json) : {};
  } catch {
    if (r.ok)
      throw new ApiError(
        502,
        "bad-response",
        "The SEAM API returned an unreadable response. Please retry.",
      );
  }
  // A non-JSON 2xx means we reached something that is not the SEAM API (e.g. a static host); fail closed.
  if (r.ok && !isJson)
    throw new ApiError(502, "api-unreachable", "The SEAM API is not reachable from this page.");
  if (!r.ok) {
    if (r.status === 401 && t && t === token) {
      session.clear();
      window.dispatchEvent(new Event("seam:session-expired"));
    }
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
  portfolio,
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
  paperSessions: (id: string) =>
    call<{ sessions: PaperSessionView[]; feed: string; note: string }>(
      "GET",
      `/v1/strategies/${id}/paper`,
    ),
  startPaper: (
    id: string,
    b: { version: number; initialQuote: number; feeBps: number; slippageBps: number },
  ) => call<{ session: PaperSessionView }>("POST", `/v1/strategies/${id}/paper`, b),
  stopPaper: (sessionId: string) =>
    call<{ session: PaperSessionView }>("POST", `/v1/paper/${sessionId}/stop`, {}),
  creditDeployments: () =>
    call<{ deployments: Json[]; label: string }>("GET", "/v1/credit/deployments"),
  loansOf: (h160: string) =>
    call<{ loans: LoanView[] }>("GET", `/v1/credit/accounts/${h160}/loans`),
  loan: (id: string) => call<{ loan: LoanView }>("GET", `/v1/credit/loans/${id}`),
  creditBuild: (b: CreditBuildInput) =>
    call<{ build: CreditBuildResult }>("POST", "/v1/credit/build", b).then((r) => r.build),
  health: () => call<Health>("GET", "/v1/health"),
  calc: <T = Json>(
    kind: "yield" | "impermanent-loss" | "stress" | "credit" | "refinance",
    body: unknown,
  ) => call<{ result: T; label: string }>("POST", `/v1/calc/${kind}`, body),
  refinance: (id: string) =>
    call<{ comparison: RefinanceComparison; label: string }>(
      "GET",
      `/v1/credit/loans/${id}/refinance`,
    ),
};

export { units, pct } from "./format";
