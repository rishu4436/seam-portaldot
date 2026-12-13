import { useState } from "react";
import { api, type LoanView } from "../api";
import { useApp } from "../ctx";
import { useAsync } from "../hooks";
import { MODULES, moduleById } from "../modules";
import { amount } from "../format";
import { asPortfolio, allocation } from "../portfolio-model";
import {
  AllocationBar,
  Card,
  Err,
  Icon,
  Notice,
  PageHead,
  Provenance,
  Skeleton,
  Stat,
  StatusBadge,
} from "../ui";

const workspace = [
  ["portfolio", "markets", "liquidity", "credit"],
  ["strategies", "agent", "activity", "settings"],
].map((group) => group.map((id) => moduleById(id)!));

export function Overview() {
  const { user, h160, go, openWallet } = useApp();
  const [showHealth, setShowHealth] = useState(false);
  const health = useAsync(() => api.health(), [], showHealth);
  const pf = useAsync(
    () => api.portfolio(user!).then((r) => asPortfolio(r.portfolio)),
    [user],
    !!user,
  );
  const loans = useAsync(() => api.loansOf(h160!).then((r) => r.loans), [h160], !!h160);
  const p = pf.data;
  const parts = p ? allocation(p.holdings) : [];
  const alerts: {
    tone: "warn" | "danger" | "info";
    text: string;
    to?: Parameters<typeof go>[0];
  }[] = [];
  if (p?.incomplete.length)
    alerts.push({
      tone: "warn",
      text: "Some balances or prices are missing. Net worth is a lower bound.",
      to: "portfolio",
    });
  else if (p?.valuation?.complete === false)
    alerts.push({
      tone: "info",
      text: `${p.valuation.unpriced?.length ?? 0} holding(s) have no reliable on-chain price, so net worth is a lower bound.`,
      to: "portfolio",
    });
  for (const l of loans.data ?? []) {
    const borrower = l.borrower?.toLowerCase() === h160;
    const secs = l.secondsToMaturity == null ? null : Number(l.secondsToMaturity);
    if (borrower && l.state === "active" && secs !== null && secs < 3 * 86400)
      alerts.push({
        tone: secs <= 0 ? "danger" : "warn",
        text:
          secs <= 0
            ? `Loan #${l.id} is past maturity. Repay before the grace period ends or the lender can claim your collateral.`
            : `Loan #${l.id} matures in ${(secs / 3600).toFixed(1)} h.`,
        to: "credit",
      });
  }
  return (
    <>
      {user ? (
        <PageHead title="Overview">Your positions on Portaldot V3 testnet.</PageHead>
      ) : (
        <section className="hero" aria-labelledby="welcome">
          <img className="hero-art" alt="" src="/seam-layers.svg" width="600" height="324" />
          <div className="hero-copy">
            <span className="hero-tag">
              <span aria-hidden="true" /> Portaldot V3 testnet
            </span>
            <h1 id="welcome">Welcome to SEAM</h1>
            <p>
              Sign in with your wallet to track your portfolio, swap tokens and stake tPOT. You
              approve every transaction.
            </p>
            <div className="row">
              <button className="btn primary" onClick={openWallet}>
                <Icon name="wallet" /> Connect wallet
              </button>
              <button className="btn ghost" onClick={() => go("markets")}>
                Explore markets <Icon name="arrow" size={17} />
              </button>
            </div>
          </div>
        </section>
      )}
      {user && (
        <div className="grid stats overview-stats">
          <Card>
            <Stat
              label="Net worth (tPOT)"
              testId="ov-net-worth"
              value={
                pf.loading ? (
                  <Skeleton rows={1} />
                ) : p ? (
                  amount(p.valuation?.netWorthWad ?? null, 18)
                ) : (
                  "—"
                )
              }
              hint={
                p?.valuation?.complete === false
                  ? "Lower bound · partial valuation"
                  : p
                    ? `Block #${p.block?.number ?? "?"}`
                    : undefined
              }
            />
          </Card>
          <Card>
            <Stat
              label="Holdings"
              value={p ? p.holdings.filter((h) => h.kind !== "lp").length : "—"}
            />
          </Card>
          <Card>
            <Stat label="LP positions" value={p ? p.lpPositions.length : "—"} />
          </Card>
          <Card>
            <Stat
              label="Active loans"
              value={
                loans.data ? loans.data.filter((l: LoanView) => l.state === "active").length : "—"
              }
              hint={loans.error ? "Credit reader unavailable" : undefined}
            />
          </Card>
        </div>
      )}
      {user && (
        <div className="grid two">
          <Card title="Allocation" sub="Share of priced value">
            <Err e={pf.error} retry={pf.reload} />
            {pf.loading && <Skeleton />}
            {p &&
              (parts.length ? (
                <AllocationBar parts={parts} />
              ) : (
                <p className="hint">Nothing priced yet.</p>
              ))}
            {p && <Provenance>Prices: {p.priceSource ?? "unknown source"}</Provenance>}
          </Card>
          <Card
            title="Alerts"
            testId="alerts"
            actions={
              <button className="link" onClick={() => go("activity")}>
                View activity
              </button>
            }
          >
            <Err e={loans.error} retry={loans.reload} />
            {(pf.loading || loans.loading) && (
              <p className="hint" role="status">
                Checking portfolio and loans…
              </p>
            )}
            {!alerts.length && !pf.loading && !loans.loading && (
              <p className="hint">
                {!p || !loans.data
                  ? "Some checks are unavailable."
                  : "No portfolio or loan alerts."}
              </p>
            )}
            {alerts.map((a, i) => (
              <Notice key={i} tone={a.tone}>
                {a.text}{" "}
                {a.to && (
                  <button className="link" onClick={() => go(a.to!)}>
                    Open
                  </button>
                )}
              </Notice>
            ))}
          </Card>
        </div>
      )}

      <section className="actions" aria-labelledby="quick-actions">
        <h2 id="quick-actions">Quick actions</h2>
        <div className="action-grid">
          {(
            [
              ["swap", "Swap", "Trade on the native DEX"],
              ["earn", "Earn", "Stake tPOT in a pool"],
              ["shield", "Shield", "Review access to your assets"],
            ] as const
          ).map(([id, title, detail]) => (
            <button key={id} className={"action action-" + id} onClick={() => go(id)}>
              <span className="action-icon">
                <Icon name={id} size={24} />
              </span>
              <span>
                <b>{title}</b>
                <small>{detail}</small>
              </span>
              <Icon name="arrow" size={18} />
            </button>
          ))}
        </div>
      </section>
      <section className="directory" data-testid="modules" aria-labelledby="workspace">
        <h2 id="workspace">Workspace</h2>
        <div className="directory-grid">
          {workspace.map((group) => (
            <div className="directory-list" key={group[0]!.id}>
              {group.map((m) => (
                <button className="mod" key={m.id} onClick={() => go(m.id)}>
                  <span className="mod-icon">
                    <Icon name={m.id} size={21} />
                  </span>
                  <span className="mod-text">
                    <b>{m.label}</b>
                    <small>{m.summary}</small>
                  </span>
                  <Icon name="arrow" size={16} />
                </button>
              ))}
            </div>
          ))}
        </div>
        <details className="availability" onToggle={(e) => setShowHealth(e.currentTarget.open)}>
          <summary>Feature availability and service status</summary>
          <ul className="availability-list">
            {MODULES.filter((m) => m.id !== "overview").map((m) => (
              <li key={m.id}>
                <button className="link" onClick={() => go(m.id)}>
                  {m.label}
                </button>
                <StatusBadge status={m.status} />
              </li>
            ))}
          </ul>
          <Err e={health.error} retry={health.reload} />
          {health.data && (
            <ul className="kv">
              <li>
                <span>SEAM API</span>
                <b className="ok">online</b>
              </li>
              <li>
                <span>Native chain</span>
                <b>{health.data.chainId.replace("polkadot:", "genesis ").slice(0, 24)}…</b>
              </li>
              <li>
                <span>External market data</span>
                <b>
                  {health.data.marketData === "configured"
                    ? "configured"
                    : `waiting for provider keys (${health.data.missingProviderKeys.join(", ") || "none"})`}
                </b>
              </li>
            </ul>
          )}
          {health.loading && <Skeleton rows={2} />}
        </details>
      </section>
    </>
  );
}
