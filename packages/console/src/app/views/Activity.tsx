// Activity and alerts: what needs the user's attention, from real records only. Loans come from the chain through the
// SEAM API, allowances from the live Assets pallet, and swaps from the journal this browser keeps. Read-only: every
// fix happens in its own module and is signed in the user's wallet.
import { useMemo } from "react";
import { api } from "../api";
import { useApp } from "../ctx";
import { useAsync } from "../hooks";
import { ago, short } from "../format";
import { scanApprovals } from "../shield";
import { browserKV } from "../../lib/runstore";
import { NativeSwapStore } from "../../lib/native-swap-store";
import {
  approvalAlerts,
  loanAlerts,
  sortAlerts,
  swapActivity,
  swapAlerts,
  type Alert,
} from "../activity-model";
import { Card, Empty, Err, Notice, PageHead, Provenance, Skeleton } from "../ui";

const TONE: Record<Alert["tone"], "danger" | "warn" | "info"> = {
  critical: "danger",
  warning: "warn",
  info: "info",
};
const ACTION: Record<Alert["module"], string> = {
  credit: "Open Credit",
  shield: "Review in Shield",
  swap: "Open Swap",
};

function readJournal() {
  const kv = browserKV();
  if (!kv)
    return {
      rows: [],
      error: "Browser storage is unavailable, so this browser's swap journal can't be read.",
    };
  try {
    return { rows: new NativeSwapStore(kv).list(), error: undefined };
  } catch (x) {
    return { rows: [], error: x instanceof Error ? x.message : String(x) };
  }
}

export function Activity() {
  const { user, h160, kvm, go, openWallet } = useApp();
  const loans = useAsync(() => api.loansOf(h160!).then((r) => r.loans), [h160], !!h160);
  const approvals = useAsync(
    () => scanApprovals({ native: user, kvm: kvm?.address }),
    [user, kvm?.address],
    !!(user || kvm),
  );
  const journal = useMemo(readJournal, []);
  const swaps = useMemo(() => swapActivity(journal.rows, user), [journal, user]);
  const alerts = useMemo(
    () =>
      sortAlerts([
        ...(loans.data && h160 ? loanAlerts(loans.data, h160) : []),
        ...(approvals.data ? approvalAlerts(approvals.data.approvals) : []),
        ...swapAlerts(swaps),
      ]),
    [loans.data, approvals.data, swaps, h160],
  );
  const checking = loans.loading || approvals.loading;
  const reload = () => {
    loans.reload();
    approvals.reload();
  };

  return (
    <>
      <PageHead title="Activity" status="read-only">
        What needs your attention across SEAM: loans close to maturity, allowances other accounts
        can still spend, and swaps waiting for verification. Built only from the live chain and your
        own records; fixing anything happens in its module and is signed in your wallet.
      </PageHead>
      {!user && !kvm ? (
        <Card testId="activity-alerts" title="Alerts">
          <div className="empty">
            <p className="empty-title">Connect a wallet to see alerts for your accounts</p>
            <button type="button" className="btn primary" onClick={openWallet}>
              Connect wallet
            </button>
          </div>
        </Card>
      ) : (
        <Card
          testId="activity-alerts"
          title="Alerts"
          sub={
            checking
              ? "Checking loans and allowances…"
              : `${alerts.length} open${loans.error || approvals.error ? " · some checks could not run" : ""}`
          }
          actions={
            <button type="button" className="btn ghost sm" onClick={reload} disabled={checking}>
              Refresh
            </button>
          }
        >
          <Err e={loans.error} retry={loans.reload} />
          <Err e={approvals.error} retry={approvals.reload} />
          {checking && !alerts.length && <Skeleton rows={2} />}
          {!checking && !alerts.length && !loans.error && !approvals.error && (
            <Empty title="Nothing needs your attention">
              No loans near maturity, no open allowances and no unverified swaps.
            </Empty>
          )}
          {alerts.length > 0 && (
            <ul className="alerts" aria-live="polite">
              {alerts.map((a) => (
                <li key={a.id} data-alert={a.tone}>
                  <Notice tone={TONE[a.tone]}>
                    <div className="alert-row">
                      <div>
                        <b>{a.title}</b>
                        <p>{a.body}</p>
                      </div>
                      <button type="button" className="btn sm" onClick={() => go(a.module)}>
                        {ACTION[a.module]}
                      </button>
                    </div>
                  </Notice>
                </li>
              ))}
            </ul>
          )}
          {approvals.data && !approvals.data.complete && (
            <Notice tone="warn">
              Some assets could not be read from the node, so this list may be incomplete.
            </Notice>
          )}
          <Provenance>
            {h160
              ? `Loans of ${short(h160, 8, 6)} on SeamP2PCredit`
              : "Loans: sign in with a Portaldot account"}
            {approvals.data
              ? ` · allowances across ${approvals.data.assets} assets at block #${approvals.data.block.toLocaleString("en-US")}`
              : ""}
          </Provenance>
        </Card>
      )}
      <Card
        testId="activity-swaps"
        title="Your swaps in this browser"
        sub="This browser's swap journal, with each transaction hash and its on-chain verification."
      >
        <Err e={journal.error} />
        {!swaps.length ? (
          <Empty title="No swaps recorded in this browser">
            Swaps you sign from this browser appear here with their on-chain verification.
          </Empty>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">Swap</th>
                  <th scope="col">Status</th>
                  <th scope="col">Transaction</th>
                </tr>
              </thead>
              <tbody>
                {swaps.map((s) => (
                  <tr key={s.id} data-swap-state={s.state}>
                    <td>{ago(s.at)}</td>
                    <td>{s.direction}</td>
                    <td>
                      <span className={`pill pill-swap-${s.state}`}>{s.label}</span>
                    </td>
                    <td>
                      {s.hash ? <code title={s.hash}>{short(s.hash, 10, 6)}</code> : "—"}
                      {s.block ? ` · block #${s.block.toLocaleString("en-US")}` : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Notice tone="info">
        Alerts are shown in the app only. Email and push delivery are not offered in this testnet
        build.
      </Notice>
    </>
  );
}
