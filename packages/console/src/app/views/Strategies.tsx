import { useState } from "react";
import { api, type BacktestResult, type Json, type PaperSessionView } from "../api";
import { errText, useApp } from "../ctx";
import { ago } from "../format";
import { useAsync } from "../hooks";
import { Card, Empty, Err, Notice, PageHead, Provenance, Skeleton, Stat } from "../ui";

const SORTS: [string, string][] = [
  ["transparent", "Most transparent"],
  ["most-verified", "Most verified"],
  ["lowest-drawdown", "Lowest drawdown"],
  ["newest", "Newest"],
];
const pctOf = (x: number) => `${(x * 100).toFixed(2)}%`;

export function Strategies() {
  const [sort, setSort] = useState("transparent");
  const list = useAsync(() => api.strategies(sort), [sort]);
  const [sel, setSel] = useState<{ strategy: Json; trackRecords: Json }>();
  const [bt, setBt] = useState<BacktestResult>();
  const [ds, setDs] = useState("seam-e2e-daily");
  const [e, setE] = useState<string>();
  const [busy, setBusy] = useState(false);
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
    setE(undefined);
    setBusy(true);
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
    } finally {
      setBusy(false);
    }
  };
  const tr = sel?.trackRecords as Json | undefined;
  return (
    <>
      <PageHead title="Strategies" status="simulated">
        A transparent marketplace. Strategies are reviewed and backtested by SEAM before listing;
        live results count only from verified transactions. No copy-trading, and returns are not a
        ranking input.
      </PageHead>
      <Card
        title="Strategy marketplace"
        testId="strategies"
        actions={
          <select
            className="input sm"
            aria-label="Sort strategies"
            value={sort}
            onChange={(e) => setSort(e.target.value)}
          >
            {SORTS.map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </select>
        }
      >
        <Err e={list.error} retry={list.reload} />
        {list.loading && <Skeleton rows={3} />}
        {list.data && <p className="hint">Ranked by {list.data.ranking}.</p>}
        {list.data && !list.data.strategies.length && (
          <Empty title="No published strategies yet">
            Strategies appear here once a creator publishes one and it passes SEAM's review.
          </Empty>
        )}
        <ul className="strat-list">
          {list.data?.strategies.map((s) => (
            <li key={s.id}>
              <button
                className={`strat${(sel?.strategy as Json | undefined)?.id === s.id ? " on" : ""}`}
                onClick={() => void open(s.id)}
              >
                <span className="strat-main">
                  <b>{s.title}</b>
                  <small>{s.objective}</small>
                </span>
                <span className="strat-meta">
                  <span className={`pill pill-risk-${s.risk ?? "unknown"}`}>
                    risk {s.risk ?? "?"}
                  </span>
                  <span>v{s.version}</span>
                  <span>score {s.score}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </Card>
      <Err e={e} />
      {sel && (
        <Card title={String((sel.strategy as Json).title)} testId="strategy-detail">
          <p>{String((sel.strategy as Json).objective)}</p>
          <p className="hint">{String(tr?.note ?? "")}</p>
          <div className="grid stats inner">
            <Stat
              label="Backtests (SEAM-run)"
              testId="backtest-count"
              value={`${(tr?.backtest as unknown[] | undefined)?.length ?? 0} on record`}
            />
            <Stat
              label="Live (verified receipts only)"
              value={`${(tr?.live as unknown[] | undefined)?.length ?? 0} on record`}
            />
          </div>
          <div className="form-row">
            <label className="field">
              Dataset
              <input
                className="input"
                id="dataset"
                value={ds}
                onChange={(e) => setDs(e.target.value)}
                aria-label="Dataset"
              />
            </label>
            <button className="btn primary" disabled={busy} onClick={() => void runBacktest()}>
              Run backtest on SEAM data
            </button>
          </div>
          {bt && (
            <div data-testid="backtest-result" className="bt">
              <div className="grid stats inner">
                <Stat
                  label="Return"
                  value={pctOf(bt.totalReturn)}
                  hint={`Hold: ${pctOf(bt.benchmarkReturn)}`}
                />
                <Stat label="Max drawdown" value={pctOf(bt.maxDrawdown)} />
                <Stat
                  label="Fills"
                  value={bt.fills.length}
                  hint={`Fees ${bt.feesPaid.toFixed(2)}`}
                />
              </div>
              <p className="sr-only">
                Return {pctOf(bt.totalReturn)} (hold: {pctOf(bt.benchmarkReturn)}) · max drawdown{" "}
                {pctOf(bt.maxDrawdown)} · {bt.fills.length} fills
              </p>
              {bt.warnings.map((w, i) => (
                <Notice tone="warn" key={i}>
                  {w}
                </Notice>
              ))}
              <Notice tone="warn">
                Backtests are historical simulations, not a promise of future results.
              </Notice>
            </div>
          )}
          <PaperTrading
            id={String((sel.strategy as Json).id)}
            version={Number((sel.strategy as Json).publishedVersion ?? 1)}
          />
          <Provenance>
            Activation creates unsigned steps only; every trade needs your wallet's approval.
          </Provenance>
        </Card>
      )}
    </>
  );
}

/** Paper trading: SEAM-run simulation on live prices pushed by the SEAM worker feed. Never places orders. */
function PaperTrading({ id, version }: { id: string; version: number }) {
  const { user, openWallet } = useApp();
  const list = useAsync(() => api.paperSessions(id), [id, user], !!user);
  const [busy, setBusy] = useState(false);
  const [e, setE] = useState<string>();
  const act = async (f: () => Promise<unknown>) => {
    setBusy(true);
    setE(undefined);
    try {
      await f();
      list.reload();
    } catch (x) {
      setE(errText(x));
    } finally {
      setBusy(false);
    }
  };
  const mine = (list.data?.sessions ?? []).filter((s) => s.mine);
  const running = mine.find((s) => s.stoppedAt === null);
  return (
    <section className="paper" data-testid="paper" aria-labelledby={`paper-${id}`}>
      <h3 id={`paper-${id}`}>Paper trading</h3>
      {!user ? (
        <p className="hint">
          <button type="button" className="link" onClick={openWallet}>
            Connect your wallet
          </button>{" "}
          to paper-trade this strategy on live prices. No real orders are placed.
        </p>
      ) : (
        <>
          <p className="hint">
            {list.data?.note ??
              "Simulated fills on live prices from the SEAM worker feed; no real orders."}
          </p>
          <Err e={list.error ?? e} retry={list.error ? list.reload : undefined} />
          {list.loading && <Skeleton rows={1} />}
          {list.data && (
            <div className="form-actions">
              {running ? (
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => void act(() => api.stopPaper(running.id))}
                >
                  Stop paper session
                </button>
              ) : (
                <button
                  type="button"
                  className="btn primary"
                  disabled={busy}
                  onClick={() =>
                    void act(() =>
                      api.startPaper(id, {
                        version,
                        initialQuote: 1000,
                        feeBps: 30,
                        slippageBps: 50,
                      }),
                    )
                  }
                >
                  Start paper trading
                </button>
              )}
              <button type="button" className="btn ghost sm" onClick={list.reload}>
                Refresh
              </button>
            </div>
          )}
          {mine.length > 0 && (
            <ul className="paper-list">
              {mine.map((s) => (
                <PaperRow key={s.id} s={s} />
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

function PaperRow({ s }: { s: PaperSessionView }) {
  const started = s.startedAt * 1000;
  return (
    <li data-paper-session={s.stoppedAt === null ? "running" : "stopped"}>
      <div className="paper-head">
        <span className={`pill ${s.stoppedAt === null ? "pill-current" : ""}`}>
          {s.stoppedAt === null ? "running" : "stopped"}
        </span>
        <small>
          v{s.version} · started {ago(started)} · {s.bars} price bar{s.bars === 1 ? "" : "s"}
          {s.lastBarAt ? ` · last ${ago(s.lastBarAt * 1000)}` : ""}
        </small>
      </div>
      {s.result ? (
        <p data-testid="paper-result">
          Paper return {pctOf(s.result.totalReturn)} (hold {pctOf(s.result.benchmarkReturn)}) · max
          drawdown {pctOf(s.result.maxDrawdown)} · {s.result.fills.length} simulated fill
          {s.result.fills.length === 1 ? "" : "s"}
        </p>
      ) : (
        <p className="hint">
          {s.bars === 0
            ? "Waiting for the first live price bars from the SEAM worker feed. Results appear after three bars; nothing is back-filled."
            : "Collecting price bars; results appear after three."}
        </p>
      )}
    </li>
  );
}
