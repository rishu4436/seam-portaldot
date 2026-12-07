import { useState } from "react";
import { api, type BacktestResult, type Json } from "../api";
import { errText } from "../ctx";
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
          <Provenance>
            Activation creates unsigned steps only; every trade needs your wallet's approval.
          </Provenance>
        </Card>
      )}
    </>
  );
}
