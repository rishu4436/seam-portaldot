// Activity and alerts: what needs the user's attention, from real records only. Loans come from the chain through the
// SEAM API, allowances from the live Assets pallet, and swaps from the journal this browser keeps. Read-only: every
// fix happens in its own module and is signed in the user's wallet.
import { useEffect, useMemo } from "react";
import { api } from "../api";
import { useApp } from "../ctx";
import { useAsync } from "../hooks";
import { ago, short } from "../format";
import { scanApprovals } from "../shield";
import { browserKV } from "../../lib/runstore";
import { NATIVE_SWAP_STORE, NativeSwapStore } from "../../lib/native-swap-store";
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
      error: "Allow browser storage to read your saved swaps, then retry.",
    };
  try {
    return { rows: new NativeSwapStore(kv).list(), error: undefined };
  } catch {
    return {
      rows: [],
      error: "Unable to read the swap journal. Check your history in Swap before signing again.",
    };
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
  const {
    data: journal,
    loading: readingJournal,
    reload: refreshJournal,
  } = useAsync(async () => readJournal(), [user], !!user);
  useEffect(() => {
    if (!user) return;
    const onStorage = (event: StorageEvent) => {
      if (event.key === NATIVE_SWAP_STORE || event.key === null) refreshJournal();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [user, refreshJournal]);
  const swaps = useMemo(() => swapActivity(journal?.rows ?? [], user), [journal, user]);
  const alerts = useMemo(
    () =>
      sortAlerts([
        ...(loans.data && h160 ? loanAlerts(loans.data, h160) : []),
        ...(approvals.data ? approvalAlerts(approvals.data.approvals) : []),
        ...swapAlerts(swaps),
      ]),
    [loans.data, approvals.data, swaps, h160],
  );
  const checking = loans.loading || approvals.loading || readingJournal;
  const complete = !!(loans.data && approvals.data?.complete && journal && !journal.error);
  const reload = () => {
    refreshJournal();
    loans.reload();
    approvals.reload();
  };

  return (
    <>
      <PageHead title="Activity" status="read-only">
        Review upcoming loan payments, open allowances and swaps awaiting verification.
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
            checking ? (
              <span role="status">Checking your accounts…</span>
            ) : (
              <span role="status">
                {alerts.length ? `${alerts.length} open · ` : ""}
                {complete ? "All checks complete" : "Some checks are incomplete"}
              </span>
            )
          }
          actions={
            <button type="button" className="btn ghost sm" onClick={reload} disabled={checking}>
              {checking ? "Refreshing…" : "Refresh"}
            </button>
          }
        >
          <Err e={loans.error && `Loan check failed. ${loans.error}`} retry={loans.reload} />
          <Err
            e={approvals.error && `Allowance check failed. ${approvals.error}`}
            retry={approvals.reload}
          />
          {!user && (
            <Notice>
              <div className="alert-row">
                <p>
                  Only KVM allowances are included. Sign in with a Portaldot wallet to check loans
                  and swaps.
                </p>
                <button type="button" className="btn sm" onClick={openWallet}>
                  Connect wallet
                </button>
              </div>
            </Notice>
          )}
          {journal?.error && (
            <Notice tone="warn">Swap alerts are unavailable. Retry the journal below.</Notice>
          )}
          {approvals.data && !approvals.data.complete && !approvals.loading && (
            <Notice tone="warn">
              Some assets could not be checked. Other allowances may still be active.
            </Notice>
          )}
          {checking && !alerts.length && <Skeleton rows={2} />}
          {!checking && !alerts.length && complete && (
            <Empty title="Nothing needs your attention">
              No payments are due within three days. No open allowances or pending swaps were found.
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
          {(loans.data || approvals.data) && (
            <Provenance>
              {[
                loans.data && h160 && `Loans for ${short(h160, 8, 6)}`,
                approvals.data &&
                  `Allowances across ${approvals.data.assets} assets at block #${approvals.data.block.toLocaleString("en-US")}`,
              ]
                .filter(Boolean)
                .join(" · ")}
            </Provenance>
          )}
        </Card>
      )}
      {journal && user && (
        <Card
          testId="activity-swaps"
          title="Your swaps in this browser"
          sub={`Saved transactions for ${short(user, 8, 6)} and their last verification status.`}
        >
          {journal.error ? (
            <Err e={journal.error} retry={refreshJournal} />
          ) : !swaps.length ? (
            <Empty title="No swaps recorded in this browser">
              Swaps signed here with this account will appear in this list.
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
      )}
      <Provenance>
        Alerts appear in SEAM only. Email and push notifications are unavailable on testnet.
      </Provenance>
    </>
  );
}
