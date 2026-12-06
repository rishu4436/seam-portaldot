// SEAM consumer app: portfolio, agent, strategies, credit and settings over the SEAM API. Testnet only.
// Every figure comes from the API (computed by SEAM, never by a model). Transaction steps are shown for review and
// are signed only in the user's own wallet; this app never signs transactions.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  ApiError,
  api,
  apiBase,
  pct,
  session,
  units,
  type AgentAnswer,
  type BacktestResult,
  type AgentMode,
  type Json,
  type LoanView,
  type Preferences,
  type RefinanceComparison,
  type StrategySummary,
  type UnsignedStep,
} from "./api";
import { connectWallet, injectedWallets, reviveH160, signMessage } from "./wallet";

type Tab = "overview" | "agent" | "strategies" | "credit" | "settings";
const TABS: [Tab, string][] = [
  ["overview", "Overview"],
  ["agent", "Agent"],
  ["strategies", "Strategies"],
  ["credit", "Credit"],
  ["settings", "Settings"],
];
const readTab = (): Tab => {
  const t = new URLSearchParams(location.search).get("tab");
  return TABS.some(([k]) => k === t) ? (t as Tab) : "overview";
};
const errText = (e: unknown) =>
  e instanceof ApiError
    ? e.status === 503
      ? `Not available on this server: ${e.message}`
      : e.message
    : e instanceof Error
      ? e.message
      : String(e);
/** Assets-pallet ERC-20 precompile address: 0x{assetId u32 BE}{12 zero bytes}00010000. */
const precompile = (id: number) => `0x${id.toString(16).padStart(8, "0")}${"0".repeat(24)}00010000`;
const decimalsByToken = (deps: Json[]) =>
  Object.fromEntries(
    deps.flatMap((x) =>
      ((x.assets as { assetId: number; decimals: number }[] | undefined) ?? []).map((a) => [
        precompile(a.assetId),
        a.decimals,
      ]),
    ),
  );
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

function Card({
  title,
  children,
  testId,
}: {
  title: string;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <section className="card" data-testid={testId}>
      <h2>{title}</h2>
      {children}
    </section>
  );
}
function Err({ e }: { e?: string }) {
  return e ? (
    <p className="error" role="alert">
      {e}
    </p>
  ) : null;
}
function Steps({ steps }: { steps: UnsignedStep[] }) {
  return (
    <div className="steps" data-testid="unsigned-steps">
      <p className="hint">
        Unsigned. Review each call in your wallet before signing. SEAM never signs for you.
      </p>
      <ol>
        {steps.map((s, i) => (
          <li key={i}>
            <b>{s.what}</b>
            <code title={s.data}>
              to {short(s.to)} · {s.data.slice(0, 10)}… ({(s.data.length - 2) / 2} bytes)
            </code>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function App() {
  const [tab, setTab] = useState<Tab>(readTab);
  const [user, setUser] = useState<string | null>(null);
  const [authErr, setAuthErr] = useState<string>();
  const [busy, setBusy] = useState(false);
  const go = (t: Tab) => {
    const u = new URL(location.href);
    u.searchParams.set("tab", t);
    history.replaceState({}, "", u);
    setTab(t);
  };
  useEffect(() => {
    if (!session.get()) return;
    api
      .me()
      .then((m) => setUser(m.address))
      .catch(() => session.clear());
  }, []);
  const signIn = async () => {
    setBusy(true);
    setAuthErr(undefined);
    try {
      const wallets = injectedWallets();
      if (!wallets.length)
        throw new Error(
          "No wallet extension found. Install a Polkadot wallet (e.g. Talisman, SubWallet).",
        );
      const { accounts, ext } = await connectWallet(wallets[0]!);
      const address = accounts[0]!.address;
      const { message } = await api.challenge(address);
      const signature = await signMessage(ext, address, message);
      const v = await api.verify(message, signature);
      session.set(v.token);
      setUser(v.address ?? address);
    } catch (e) {
      setAuthErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const signOut = async () => {
    await api.logout().catch(() => undefined);
    session.clear();
    setUser(null);
  };
  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          SEAM <span className="testnet">Portaldot V3 testnet · not audited</span>
        </div>
        <nav aria-label="Sections">
          {TABS.map(([k, label]) => (
            <button key={k} aria-current={tab === k ? "page" : undefined} onClick={() => go(k)}>
              {label}
            </button>
          ))}
        </nav>
        <div className="who">
          {user ? (
            <>
              <span data-testid="signed-in" title={user}>
                {short(user)}
              </span>
              <button onClick={signOut}>Sign out</button>
            </>
          ) : (
            <button onClick={signIn} disabled={busy} data-testid="sign-in">
              {busy ? "Waiting for wallet…" : "Sign in with wallet"}
            </button>
          )}
        </div>
      </header>
      <Err e={authErr} />
      <main>
        {tab === "overview" && <Overview user={user} />}
        {tab === "agent" && <Agent user={user} />}
        {tab === "strategies" && <Strategies />}
        {tab === "credit" && <Credit user={user} />}
        {tab === "settings" && <Settings user={user} />}
      </main>
      <footer>
        API: {apiBase() || "same origin"} · Figures are computed by SEAM from chain and provider
        data, never by an AI model.
      </footer>
    </div>
  );
}

const needSignIn = <p className="hint">Sign in with your wallet to see this.</p>;

function Overview({ user }: { user: string | null }) {
  const [p, setP] = useState<Json>();
  const [e, setE] = useState<string>();
  useEffect(() => {
    if (!user) return;
    api
      .portfolio(user)
      .then((r) => setP(r.portfolio))
      .catch((x) => setE(errText(x)));
  }, [user]);
  if (!user) return <Card title="Portfolio">{needSignIn}</Card>;
  const holdings = (p?.holdings as Json[] | undefined) ?? [];
  const val = p?.valuation as Json | undefined;
  return (
    <Card title="Portfolio" testId="portfolio">
      <Err e={e} />
      {!p && !e && <p className="hint">Reading Portaldot V3…</p>}
      {p && (
        <>
          <p className="big" data-testid="net-worth">
            {units(String(val?.netWorthWad ?? ""), 18)} tPOT
            {val && val.complete === false && (
              <small> (lower bound: some holdings have no reliable price)</small>
            )}
          </p>
          <table>
            <thead>
              <tr>
                <th>Holding</th>
                <th>Amount</th>
                <th>Priced</th>
              </tr>
            </thead>
            <tbody>
              {holdings.map((h) => (
                <tr key={String(h.id)}>
                  <td>{String(h.id)}</td>
                  <td>{units(String(h.amount), Number(h.decimals))}</td>
                  <td>{h.price ? "yes" : "no price"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="hint">
            Block #{String((p.block as Json | undefined)?.number ?? "?")} · prices:{" "}
            {String(p.priceSource ?? "")}
          </p>
        </>
      )}
    </Card>
  );
}

const EXAMPLES = [
  "How is my portfolio today?",
  "What if DUCAT falls 20%?",
  "Which positions are at risk?",
  "Compare borrowing options",
  "Why did DUCAT decline?",
  "What do you remember about me?",
];
function Agent({ user }: { user: string | null }) {
  const [q, setQ] = useState("");
  const [mode, setMode] = useState<AgentMode>("read-only");
  const [a, setA] = useState<AgentAnswer>();
  const [e, setE] = useState<string>();
  const [busy, setBusy] = useState(false);
  if (!user) return <Card title="SEAM Agent">{needSignIn}</Card>;
  const ask = async (question: string) => {
    setBusy(true);
    setE(undefined);
    try {
      setA((await api.ask(question, mode)).answer);
    } catch (x) {
      setE(errText(x));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="SEAM Agent" testId="agent">
      <form
        onSubmit={(ev) => {
          ev.preventDefault();
          if (q.trim().length >= 2) void ask(q.trim());
        }}
      >
        <input
          aria-label="Question"
          value={q}
          maxLength={1000}
          onChange={(ev) => setQ(ev.target.value)}
          placeholder="Ask about your portfolio, loans or strategies"
        />
        <label>
          Mode{" "}
          <select
            aria-label="Mode"
            value={mode}
            onChange={(ev) => setMode(ev.target.value as AgentMode)}
          >
            <option value="read-only">Read-only</option>
            <option value="planning">Planning (drafts)</option>
            <option value="explicit-approval">Explicit approval (unsigned steps)</option>
          </select>
        </label>
        <button disabled={busy}>Ask</button>
      </form>
      <div className="chips">
        {EXAMPLES.map((x) => (
          <button key={x} type="button" onClick={() => (setQ(x), void ask(x))}>
            {x}
          </button>
        ))}
      </div>
      <Err e={e} />
      {a && (
        <div className="answer" data-testid="answer">
          <h3>{a.title}</h3>
          {a.blocked && <p className="warn">{a.blocked}</p>}
          <ul>
            {a.lines.map((l, i) => (
              <li key={i}>{l}</li>
            ))}
          </ul>
          {a.warnings.map((w, i) => (
            <p className="warn" key={i}>
              {w}
            </p>
          ))}
          {a.notes.map((n, i) => (
            <p className="hint" key={i}>
              {n}
            </p>
          ))}
          {a.unsignedSteps && <Steps steps={a.unsignedSteps} />}
          <p className="hint">
            Answered by {a.tool ?? "no tool"} · router {a.router} · mode {a.mode}
          </p>
        </div>
      )}
    </Card>
  );
}

function Strategies() {
  const [list, setList] = useState<StrategySummary[]>();
  const [ranking, setRanking] = useState("");
  const [sel, setSel] = useState<{ strategy: Json; trackRecords: Json }>();
  const [bt, setBt] = useState<BacktestResult>();
  const [e, setE] = useState<string>();
  useEffect(() => {
    api
      .strategies()
      .then((r) => (setList(r.strategies), setRanking(r.ranking)))
      .catch((x) => setE(errText(x)));
  }, []);
  const open = async (id: string) => {
    setBt(undefined);
    setE(undefined);
    try {
      setSel(await api.strategy(id));
    } catch (x) {
      setE(errText(x));
    }
  };
  const runBacktest = async () => {
    if (!sel) return;
    const s = sel.strategy as { id: string; publishedVersion?: number };
    const ds = (document.getElementById("dataset") as HTMLInputElement | null)?.value ?? "";
    setE(undefined);
    try {
      setBt(
        (
          await api.backtest(s.id, {
            version: s.publishedVersion ?? 1,
            datasetId: ds,
            initialQuote: 1000,
            feeBps: 30,
            slippageBps: 50,
          })
        ).backtest.result,
      );
      setSel(await api.strategy(s.id));
    } catch (x) {
      setE(errText(x));
    }
  };
  return (
    <>
      <Card title="Strategy marketplace" testId="strategies">
        <Err e={e} />
        {ranking && <p className="hint">Ranked by {ranking}.</p>}
        {list && !list.length && <p>No published strategies yet.</p>}
        <ul className="list">
          {list?.map((s) => (
            <li key={s.id}>
              <button onClick={() => void open(s.id)}>
                <b>{s.title}</b> v{s.version} · risk {s.risk ?? "?"} · score {s.score}
              </button>
              <small>{s.objective}</small>
            </li>
          ))}
        </ul>
      </Card>
      {sel && (
        <Card title={String((sel.strategy as Json).title)} testId="strategy-detail">
          <p>{String((sel.strategy as Json).objective)}</p>
          <p className="hint">{String((sel.trackRecords as Json).note ?? "")}</p>
          <h3>Backtests (SEAM-run)</h3>
          <p data-testid="backtest-count">
            {((sel.trackRecords as Json).backtest as unknown[] | undefined)?.length ?? 0} on record
          </p>
          <h3>Live (verified receipts only)</h3>
          <p>{((sel.trackRecords as Json).live as unknown[] | undefined)?.length ?? 0} on record</p>
          <label>
            Dataset <input id="dataset" defaultValue="seam-e2e-daily" aria-label="Dataset" />
          </label>
          <button onClick={() => void runBacktest()}>Run backtest on SEAM data</button>
          {bt && (
            <div data-testid="backtest-result">
              <p>
                Return {(bt.totalReturn * 100).toFixed(2)}% (hold:{" "}
                {(bt.benchmarkReturn * 100).toFixed(2)}%) · max drawdown{" "}
                {(bt.maxDrawdown * 100).toFixed(2)}% · {bt.fills.length} fills · fees{" "}
                {bt.feesPaid.toFixed(2)}
              </p>
              {bt.warnings.map((w, i) => (
                <p className="warn" key={i}>
                  {w}
                </p>
              ))}
              <p className="warn">
                Backtests are historical simulations, not a promise of future results.
              </p>
            </div>
          )}
        </Card>
      )}
    </>
  );
}

function Credit({ user }: { user: string | null }) {
  const [loans, setLoans] = useState<LoanView[]>();
  const [cmp, setCmp] = useState<RefinanceComparison>();
  const [e, setE] = useState<string>();
  const [dec, setDec] = useState<Record<string, number>>({});
  const h160 = user ? reviveH160(user) : null;
  useEffect(() => {
    api
      .creditDeployments()
      .then((r) => setDec(decimalsByToken(r.deployments)))
      .catch(() => undefined);
  }, []);
  const d = (token: string) => dec[token.toLowerCase()] ?? 0;
  const load = useCallback(() => {
    if (!h160) return;
    api
      .loansOf(h160)
      .then((r) => setLoans(r.loans))
      .catch((x) => setE(errText(x)));
  }, [h160]);
  useEffect(load, [load]);
  if (!user) return <Card title="P2P credit">{needSignIn}</Card>;
  const principalToken = loans?.find((l) => l.id === cmp?.loanId)?.principalToken ?? "";
  const refi = async (id: string) => {
    setE(undefined);
    try {
      setCmp((await api.refinance(id)).comparison);
    } catch (x) {
      setE(errText(x));
    }
  };
  return (
    <>
      <Card title="Your loans" testId="loans">
        <p className="hint">
          Revive address {h160}. Fixed interest, due in full even on early repayment. No price
          liquidation; an unpaid loan after maturity + grace lets the lender claim all collateral.
        </p>
        <Err e={e} />
        {loans && !loans.length && <p>No loans for this account.</p>}
        <table>
          <thead>
            <tr>
              <th>Loan</th>
              <th>Role</th>
              <th>State</th>
              <th>Outstanding</th>
              <th>APR</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {loans?.map((l) => {
              const borrower = l.borrower?.toLowerCase() === h160;
              return (
                <tr key={l.id}>
                  <td>#{l.id}</td>
                  <td>{borrower ? "borrower" : "lender"}</td>
                  <td>{l.phase}</td>
                  <td>{units(l.outstanding, d(l.principalToken))}</td>
                  <td>{pct(l.aprBps)}</td>
                  <td>
                    {borrower && l.state === "active" && (
                      <button onClick={() => void refi(l.id)}>Compare refinancing</button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Card>
      {cmp && (
        <Card title={`Refinancing loan #${cmp.loanId}`} testId="refinance">
          {cmp.notes.map((n, i) => (
            <p className="warn" key={i}>
              {n}
            </p>
          ))}
          {!cmp.options.length && <p>No open offers to refinance with.</p>}
          <table>
            <thead>
              <tr>
                <th>Offer</th>
                <th>Possible</th>
                <th>Extra time</th>
                <th>APR for extra time</th>
                <th>Own funds</th>
                <th>Collateral up front</th>
              </tr>
            </thead>
            <tbody>
              {cmp.options.map((o) => (
                <tr key={o.offerId} className={o.recommend ? "best" : ""}>
                  <td>
                    #{o.offerId}
                    {o.recommend ? " (best)" : ""}
                  </td>
                  <td title={o.reasons.join("; ")}>
                    {o.feasible ? "yes" : `no: ${o.reasons[0] ?? ""}`}
                  </td>
                  <td>{(Number(o.extensionSeconds) / 86400).toFixed(1)} days</td>
                  <td>{pct(o.extensionAprBps)}</td>
                  <td>
                    {o.cashShortfall === "0" ? "none" : units(o.cashShortfall, d(principalToken))}
                  </td>
                  <td>{units(o.collateralNeeded, d(o.collateralToken))}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {cmp.options.find((o) => o.recommend)?.steps && (
            <Steps steps={cmp.options.find((o) => o.recommend)!.steps!} />
          )}
        </Card>
      )}
    </>
  );
}

function Settings({ user }: { user: string | null }) {
  const [p, setP] = useState<Preferences>();
  const [e, setE] = useState<string>();
  const [saved, setSaved] = useState("");
  useEffect(() => {
    if (!user) return;
    api
      .memory()
      .then((r) => setP(r.preferences))
      .catch((x) => setE(errText(x)));
  }, [user]);
  if (!user) return <Card title="What SEAM remembers">{needSignIn}</Card>;
  const save = async (ev: React.FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const f = new FormData(ev.currentTarget);
    const num = (k: string) => {
      const v = String(f.get(k) ?? "").trim();
      return v === "" ? null : Math.round(Number(v) * 100);
    };
    const wl = String(f.get("watchlist") ?? "")
      .split(",")
      .map((x) => x.trim().toUpperCase())
      .filter(Boolean);
    setE(undefined);
    try {
      const r = await api.saveMemory({
        riskTolerance: f.get("riskTolerance") || null,
        maxBorrowAprBps: num("maxBorrowApr"),
        maxRefinanceAprBps: num("maxRefinanceApr"),
        watchlist: wl.length ? wl : null,
        note: String(f.get("note") ?? "").trim() || null,
      });
      setP(r.preferences);
      setSaved("Saved.");
    } catch (x) {
      setE(errText(x));
    }
  };
  const forgetAll = async () => {
    try {
      setP((await api.forget()).preferences);
      setSaved("Everything deleted.");
    } catch (x) {
      setE(errText(x));
    }
  };
  return (
    <Card title="What SEAM remembers" testId="settings">
      <p className="hint">
        Only you write these. The agent reads them; AI models never see them. Delete them any time.
      </p>
      <Err e={e} />
      {p && (
        <form onSubmit={(ev) => void save(ev)} key={JSON.stringify(p)}>
          <label>
            Risk tolerance{" "}
            <select
              name="riskTolerance"
              defaultValue={p.riskTolerance ?? ""}
              aria-label="Risk tolerance"
            >
              <option value="">not set</option>
              <option value="low">low</option>
              <option value="medium">medium</option>
              <option value="high">high</option>
            </select>
          </label>
          <label>
            Max borrowing APR %{" "}
            <input
              name="maxBorrowApr"
              inputMode="decimal"
              aria-label="Max borrowing APR"
              defaultValue={p.maxBorrowAprBps !== undefined ? String(p.maxBorrowAprBps / 100) : ""}
            />
          </label>
          <label>
            Max refinancing APR %{" "}
            <input
              name="maxRefinanceApr"
              inputMode="decimal"
              aria-label="Max refinancing APR"
              defaultValue={
                p.maxRefinanceAprBps !== undefined ? String(p.maxRefinanceAprBps / 100) : ""
              }
            />
          </label>
          <label>
            Watchlist (comma separated){" "}
            <input
              name="watchlist"
              aria-label="Watchlist"
              defaultValue={(p.watchlist ?? []).join(", ")}
            />
          </label>
          <label>
            Note (280 max){" "}
            <textarea name="note" maxLength={280} aria-label="Note" defaultValue={p.note ?? ""} />
          </label>
          <button>Save</button>{" "}
          <button type="button" className="danger" onClick={() => void forgetAll()}>
            Delete everything
          </button>
          <span className="hint" role="status">
            {saved}
          </span>
        </form>
      )}
    </Card>
  );
}
