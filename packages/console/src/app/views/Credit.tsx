import { useState } from "react";
import { api, type CreditBuildResult, type LoanView, type RefinanceComparison } from "../api";
import { errText, useApp } from "../ctx";
import { useAsync } from "../hooks";
import { amount, pct, short } from "../format";
import { Card, Empty, Err, Notice, PageHead, Provenance, Skeleton, Steps } from "../ui";
import { SignInPrompt } from "./Portfolio";

/** Assets-pallet ERC-20 precompile address: 0x{assetId u32 BE}{12 zero bytes}00010000. */
export const precompile = (id: number) =>
  `0x${id.toString(16).padStart(8, "0")}${"0".repeat(24)}00010000`;
interface Deployment {
  network: string;
  chainId: number;
  credit: string;
  assets: { assetId: number; symbol: string; decimals: number; role: string }[];
  deployTx: string;
  state: string;
}

export function Credit() {
  const { user, h160 } = useApp();
  const deps = useAsync(
    () => api.creditDeployments().then((r) => r.deployments as unknown as Deployment[]),
    [],
  );
  const loans = useAsync(() => api.loansOf(h160!).then((r) => r.loans), [h160], !!h160);
  const [cmp, setCmp] = useState<RefinanceComparison>();
  const [e, setE] = useState<string>();
  const dec: Record<string, number> = Object.fromEntries(
    (deps.data ?? []).flatMap((x) => x.assets.map((a) => [precompile(a.assetId), a.decimals])),
  );
  const d = (token: string) => dec[token.toLowerCase()] ?? 0;
  const refi = async (id: string) => {
    setE(undefined);
    try {
      setCmp((await api.refinance(id)).comparison);
    } catch (x) {
      setE(errText(x));
    }
  };
  const dep = deps.data?.[0];
  const principalToken = loans.data?.find((l) => l.id === cmp?.loanId)?.principalToken ?? "";
  return (
    <>
      <PageHead title="Credit" status="testnet">
        Peer-to-peer, fixed-term loans on the SEAM credit contract. Fixed interest, collateral held
        by the contract, no price liquidation.
      </PageHead>
      <Card title="How it works" sub="Read this before you borrow or lend">
        <ol className="how">
          <li>
            <b>Request or offer.</b> A borrower posts a request (escrows collateral) or a lender
            posts an offer (escrows principal).
          </li>
          <li>
            <b>Match.</b> The other side accepts; principal moves to the borrower.
          </li>
          <li>
            <b>Repay.</b> Principal plus the fixed interest is due in full, even on early repayment.
            Repaying releases the collateral.
          </li>
          <li>
            <b>Default.</b> If unpaid after maturity plus the grace period, the lender can claim all
            collateral.
          </li>
        </ol>
        {dep && (
          <Provenance>
            Contract {short(dep.credit, 10, 6)} on {dep.network} ·{" "}
            {dep.state.replace(/_/g, " ").toLowerCase()} · not audited
          </Provenance>
        )}
      </Card>
      {!user ? (
        <SignInPrompt what="your loans" />
      ) : (
        <Card
          testId="loans"
          title="Your loans"
          sub={`Revive address ${h160}`}
          actions={
            <button className="btn ghost sm" onClick={loans.reload}>
              Refresh
            </button>
          }
        >
          <Err e={loans.error ?? e} retry={loans.reload} />
          {loans.loading && <Skeleton rows={3} />}
          {loans.data && !loans.data.length && <Empty title="No loans for this account" />}
          {loans.data && loans.data.length > 0 && (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Loan</th>
                    <th scope="col">Role</th>
                    <th scope="col">State</th>
                    <th scope="col" className="num">
                      Outstanding
                    </th>
                    <th scope="col" className="num">
                      APR
                    </th>
                    <th scope="col" />
                  </tr>
                </thead>
                <tbody>
                  {loans.data.map((l: LoanView) => {
                    const borrower = l.borrower?.toLowerCase() === h160;
                    return (
                      <tr key={l.id}>
                        <td>#{l.id}</td>
                        <td>{borrower ? "borrower" : "lender"}</td>
                        <td>
                          <span className={`pill pill-${l.phase}`}>{l.phase}</span>
                        </td>
                        <td className="num">{amount(l.outstanding, d(l.principalToken))}</td>
                        <td className="num">{pct(l.aprBps)}</td>
                        <td>
                          {borrower && l.state === "active" && (
                            <button className="btn sm" onClick={() => void refi(l.id)}>
                              Compare refinancing
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
      {cmp && (
        <Card title={`Refinancing loan #${cmp.loanId}`} testId="refinance">
          {cmp.notes.map((n, i) => (
            <Notice tone="warn" key={i}>
              {n}
            </Notice>
          ))}
          {!cmp.options.length && <p>No open offers to refinance with.</p>}
          {cmp.options.length > 0 && (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Offer</th>
                    <th scope="col">Possible</th>
                    <th scope="col">Extra time</th>
                    <th scope="col">APR for extra time</th>
                    <th scope="col">Own funds</th>
                    <th scope="col">Collateral up front</th>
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
                        {o.cashShortfall === "0"
                          ? "none"
                          : amount(o.cashShortfall, d(principalToken))}
                      </td>
                      <td>{amount(o.collateralNeeded, d(o.collateralToken))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {cmp.options.find((o) => o.recommend)?.steps && (
            <Steps steps={cmp.options.find((o) => o.recommend)!.steps!} />
          )}
        </Card>
      )}
      {dep && <OpenLoan dep={dep} />}
    </>
  );
}

function OpenLoan({ dep }: { dep: Deployment }) {
  const principal = dep.assets.find((a) => a.role.startsWith("principal")) ?? dep.assets[0]!;
  const collateral = dep.assets.find((a) => a.role.startsWith("collateral")) ?? dep.assets[1]!;
  const [kind, setKind] = useState<"request" | "offer">("request");
  const [r, setR] = useState<CreditBuildResult>();
  const [e, setE] = useState<string>();
  const [busy, setBusy] = useState(false);
  const submit = async (ev: React.FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const f = new FormData(ev.currentTarget);
    const int = (k: string) => {
      const v = String(f.get(k) ?? "").trim();
      if (!/^\d{1,30}$/.test(v)) throw new Error(`${k}: enter a whole number.`);
      return v;
    };
    setE(undefined);
    setR(undefined);
    setBusy(true);
    try {
      setR(
        await api.creditBuild({
          chainId: dep.chainId,
          kind,
          principalAssetId: principal.assetId,
          collateralAssetId: collateral.assetId,
          principal: int("principal"),
          interest: int("interest"),
          collateral: int("collateral"),
          durationSec: String(Number(int("durationDays")) * 86400),
          gracePeriodSec: String(Number(int("graceHours")) * 3600),
          openForSec: String(Number(int("openHours")) * 3600),
        }),
      );
    } catch (x) {
      setE(errText(x));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card
      title="Open a request or offer"
      sub="SEAM validates the terms and prepares the exact calls; your wallet signs them"
      testId="credit-open"
    >
      <div className="seg-ctl" role="radiogroup" aria-label="Loan side">
        {(["request", "offer"] as const).map((k) => (
          <button
            key={k}
            role="radio"
            aria-checked={kind === k}
            className={kind === k ? "on" : ""}
            onClick={() => (setKind(k), setR(undefined))}
          >
            {k === "request" ? "Borrow (request)" : "Lend (offer)"}
          </button>
        ))}
      </div>
      <form className="form-grid" onSubmit={(ev) => void submit(ev)}>
        <label className="field">
          Principal (asset {principal.assetId}, {principal.decimals} dp)
          <input className="input" name="principal" inputMode="numeric" defaultValue="100" />
        </label>
        <label className="field">
          Fixed interest
          <input className="input" name="interest" inputMode="numeric" defaultValue="2" />
        </label>
        <label className="field">
          Collateral (asset {collateral.assetId}, {collateral.decimals} dp)
          <input className="input" name="collateral" inputMode="numeric" defaultValue="150" />
        </label>
        <label className="field">
          Duration (days)
          <input className="input" name="durationDays" inputMode="numeric" defaultValue="7" />
        </label>
        <label className="field">
          Grace period (hours)
          <input className="input" name="graceHours" inputMode="numeric" defaultValue="24" />
        </label>
        <label className="field">
          Open for (hours)
          <input className="input" name="openHours" inputMode="numeric" defaultValue="48" />
        </label>
        <div className="form-actions">
          <button className="btn primary" disabled={busy}>
            Prepare unsigned calls
          </button>
        </div>
      </form>
      <Err e={e} />
      {r && (
        <div data-testid="credit-build">
          <p>
            APR equivalent <b>{pct(r.aprBps)}</b> · contract {short(r.contract, 10, 6)}
          </p>
          {r.warnings.map((w) => (
            <Notice key={w} tone="warn">
              {w}
            </Notice>
          ))}
          <Steps steps={r.steps} />
          <Provenance>
            These are KVM (revive) calls. Sign them from a wallet that controls your revive address;
            SEAM does not submit them for you.
          </Provenance>
        </div>
      )}
    </Card>
  );
}
