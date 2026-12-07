import { api, type LoanView } from "../api";
import { useApp } from "../ctx";
import { useAsync } from "../hooks";
import { MODULES } from "../modules";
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

export function Overview() {
  const { user, h160, go, openWallet } = useApp();
  const health = useAsync(() => api.health(), []);
  const pf = useAsync(
    () => api.portfolio(user!).then((r) => asPortfolio(r.portfolio)),
    [user],
    !!user,
  );
  const loans = useAsync(() => api.loansOf(h160!).then((r) => r.loans), [h160], !!h160);
  const p = pf.data;
  const alerts: {
    tone: "warn" | "danger" | "info";
    text: string;
    to?: Parameters<typeof go>[0];
  }[] = [];
  if (p?.valuation?.complete === false)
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
      <PageHead title={user ? "Overview" : "Welcome to SEAM"}>
        {user
          ? "Your Portaldot V3 testnet position, read live from the chain."
          : "Your entire DeFi world. Unified. Self-custodial, on Portaldot. Explore freely; connect a wallet to see your own positions."}
      </PageHead>
      {!user && (
        <Card className="hero">
          <div className="hero-grid">
            <div>
              <h2>Everything SEAM can do today, in one place</h2>
              <p>
                Swap on the native DEX, borrow and lend peer to peer, test strategies on real data
                and ask the SEAM Agent about your positions. Every number is traced to the chain or
                a named source. You sign every transaction in your own wallet.
              </p>
              <div className="row">
                <button className="btn primary" onClick={openWallet}>
                  <Icon name="wallet" /> Connect wallet
                </button>
                <button className="btn" onClick={() => go("markets")}>
                  Explore markets
                </button>
              </div>
            </div>
            <ul className="facts">
              <li>
                <b>Testnet only</b>
                <span>Portaldot V3. Test assets have no value.</span>
              </li>
              <li>
                <b>Not audited</b>
                <span>Contracts and app have not been independently audited.</span>
              </li>
              <li>
                <b>No custody</b>
                <span>SEAM never holds keys or signs for you.</span>
              </li>
            </ul>
          </div>
          <p className="hint">Sign in with your wallet to see your portfolio, loans and agent.</p>
        </Card>
      )}
      {user && (
        <div className="grid stats">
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
                  ? "Lower bound: some holdings unpriced"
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
              (allocation(p.holdings).length ? (
                <AllocationBar parts={allocation(p.holdings)} />
              ) : (
                <p className="hint">Nothing priced yet.</p>
              ))}
            {p && <Provenance>Prices: {p.priceSource ?? "unknown source"}</Provenance>}
          </Card>
          <Card title="Alerts" testId="alerts">
            {!alerts.length && <p className="hint">Nothing needs your attention.</p>}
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
      <Card
        title="Modules"
        sub="What works today, and what is honestly not available yet"
        testId="modules"
      >
        <ul className="mod-grid">
          {MODULES.filter((m) => m.id !== "overview").map((m) => (
            <li key={m.id}>
              <button className="mod" onClick={() => go(m.id)}>
                <span className="mod-icon">
                  <Icon name={m.id} />
                </span>
                <span className="mod-text">
                  <b>{m.label}</b>
                  <small>{m.summary}</small>
                </span>
                <StatusBadge status={m.status} />
              </button>
            </li>
          ))}
        </ul>
      </Card>
      <Card title="Service status">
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
      </Card>
    </>
  );
}
