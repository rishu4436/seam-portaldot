// Fail-closed page for modules without verified infrastructure. No actions, no numbers that could be mistaken for live.
import { useState } from "react";
import { api } from "../api";
import { errText, useApp } from "../ctx";
import type { ModuleInfo } from "../modules";
import { Card, Err, Icon, Notice, PageHead } from "../ui";
import { pretty } from "../format";

export function Unavailable({ m }: { m: ModuleInfo }) {
  const { go } = useApp();
  return (
    <>
      <PageHead title={m.label} status="blocked">
        {m.summary}
      </PageHead>
      <Card testId="unavailable" className="blocked">
        <div className="blocked-head">
          <span className="lock-badge" aria-hidden="true">
            <Icon name="lock" size={22} />
          </span>
          <div>
            <h2>Not available yet</h2>
            <p>{m.blocker}</p>
          </div>
        </div>
        {m.unblock && (
          <>
            <h3>What would make it available</h3>
            <ul className="checklist">
              {m.unblock.map((u) => (
                <li key={u}>{u}</li>
              ))}
            </ul>
          </>
        )}
        <p className="hint">
          SEAM keeps this module switched off rather than showing simulated products as live. It is
          turned on only with testnet evidence.
        </p>
        {m.id === "lending" && (
          <button className="btn" onClick={() => go("credit")}>
            Use peer-to-peer Credit instead
          </button>
        )}
      </Card>
      {m.id === "earn" && <YieldCalc />}
    </>
  );
}

function YieldCalc() {
  const [apr, setApr] = useState("5");
  const [principal, setPrincipal] = useState("1000");
  const [periods, setPeriods] = useState(365);
  const [r, setR] = useState<{ apy: string; yearEarnings?: string; note: string }>();
  const [e, setE] = useState<string>();
  const run = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setE(undefined);
    try {
      const a = Number(apr);
      if (!(a >= 0 && a <= 1000)) throw new Error("Enter an APR between 0 and 1000%.");
      const aprFrac = (a / 100).toFixed(8).replace(/\.?0+$/, "") || "0";
      setR(
        (
          await api.calc<{ apy: string; yearEarnings?: string; note: string }>("yield", {
            apr: aprFrac,
            periodsPerYear: periods,
            principal,
          })
        ).result,
      );
    } catch (x) {
      setE(errText(x));
    }
  };
  return (
    <Card
      title="Yield calculator"
      sub="Hypothetical. Enter your own rate; SEAM does not show an APY it cannot verify."
      testId="yield-calc"
    >
      <form className="form-row" onSubmit={(ev) => void run(ev)}>
        <label className="field">
          APR %
          <input
            className="input"
            inputMode="decimal"
            value={apr}
            onChange={(e) => setApr(e.target.value)}
          />
        </label>
        <label className="field">
          Amount
          <input
            className="input"
            inputMode="decimal"
            value={principal}
            onChange={(e) => setPrincipal(e.target.value)}
          />
        </label>
        <label className="field">
          Compounding
          <select
            className="input"
            value={periods}
            onChange={(e) => setPeriods(Number(e.target.value))}
          >
            <option value={1}>Yearly</option>
            <option value={12}>Monthly</option>
            <option value={365}>Daily</option>
          </select>
        </label>
        <button className="btn">Calculate</button>
      </form>
      <Err e={e} />
      {r && (
        <Notice tone="info">
          APY <b data-testid="yield-apy">{(Number(r.apy) * 100).toFixed(4)}%</b>
          {r.yearEarnings && <> · one-year earnings {pretty(r.yearEarnings, 4)}</>}. {r.note}
        </Notice>
      )}
    </Card>
  );
}
