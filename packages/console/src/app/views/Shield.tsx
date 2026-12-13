import { useSubmissions, type RevokeResult } from "../SubmissionProvider";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { decodeAddress } from "@polkadot/util-crypto";
import type { Hex } from "@seam/compiler/facts";
import { errText, useApp } from "../ctx";
import { useAsync } from "../hooks";
import { amount, short } from "../format";
import { h160OfMapped } from "../chain";
import {
  reviewCall,
  reviewRevoke,
  scanApprovals,
  submitRevoke,
  UNLIMITED,
  type CallReview,
  type OwnedApproval,
} from "../shield";
import { payloadSigner } from "../wallet";
import { Card, Dialog, Err, Loading, Notice, PageHead, Provenance } from "../ui";

const hexOf = (ss58: string) =>
  "0x" + Array.from(decodeAddress(ss58), (b) => b.toString(16).padStart(2, "0")).join("");
const allowanceText = (v: string) =>
  BigInt(v) >= UNLIMITED ? "Unlimited" : `${BigInt(v).toLocaleString("en-US")} base units`;

export function Shield() {
  const { user } = useApp();
  return <AccountShield key={user} />;
}

function AccountShield() {
  const { user, kvm, openWallet } = useApp();
  const [review, setReview] = useState<OwnedApproval | null>(null);
  const { revoke: latest, setRevoke: setLatest } = useSubmissions();
  const scan = useAsync(
    () => scanApprovals({ native: user, kvm: kvm?.address }, true),
    [user, kvm?.address],
    !!(user || kvm),
  );
  const rescan = scan.reload;
  useEffect(() => {
    if (!latest || latest.status === "sending") return;
    const timer = setTimeout(rescan, 12_000);
    return () => clearTimeout(timer);
  }, [latest, rescan]);
  return (
    <>
      <PageHead title="Shield" status="read-only">
        See every allowance your accounts have granted, revoke the ones you no longer need, and
        check any transaction before you sign it. Shield reads the live Portaldot V3 chain and
        explains what a call does; a clean result means no supported check failed, not that a
        transaction is safe.
      </PageHead>
      <Card
        title="Allowances you granted"
        testId="shield-approvals"
        sub="Assets-pallet approvals across every registered asset. Each one holds a refundable native deposit."
        actions={
          (user || kvm) && (
            <button
              type="button"
              className="btn ghost sm"
              onClick={scan.reload}
              disabled={scan.loading}
            >
              Rescan
            </button>
          )
        }
      >
        {!user && !kvm && (
          <div className="empty">
            <p className="empty-title">Connect a wallet to scan your allowances</p>
            <button type="button" className="btn primary" onClick={openWallet}>
              Connect wallet
            </button>
          </div>
        )}
        {!review && latest && <RevokeStatus result={latest} />}
        <Err e={scan.error} retry={scan.reload} />
        {scan.loading && <Loading label="Scanning every asset on Portaldot V3…" />}
        {scan.data && !scan.loading && (
          <>
            {!scan.data.complete && (
              <Notice tone="warn">
                The scan was incomplete. Other allowances may still be active. Rescan to check
                again.
              </Notice>
            )}
            {scan.data.complete && !scan.data.approvals.length && (
              <Notice tone="ok">
                No open allowances found for the scanned accounts on Portaldot V3.
              </Notice>
            )}
            {scan.data.approvals.length > 0 && (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Asset</th>
                      <th scope="col">Granted by</th>
                      <th scope="col">Spender</th>
                      <th scope="col" className="num">
                        Allowance
                      </th>
                      <th scope="col" className="num">
                        Deposit held
                      </th>
                      <th scope="col">
                        <span className="sr-only">Action</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {scan.data.approvals.map((a) => {
                      const spenderEvm = h160OfMapped(hexOf(a.delegate));
                      return (
                        <tr key={`${a.ownerKind}:${a.assetId}:${a.delegate}`} data-approval>
                          <td>Asset {a.assetId}</td>
                          <td>
                            {a.ownerKind === "native" ? "Your wallet" : "Your MetaMask (KVM)"}
                          </td>
                          <td>
                            <code title={a.delegate}>
                              {spenderEvm ? short(spenderEvm) : short(a.delegate)}
                            </code>
                            {spenderEvm && <small className="hint"> KVM account</small>}
                          </td>
                          <td className="num">
                            {BigInt(a.amount) >= UNLIMITED ? (
                              <span className="pill pill-risk-high">Unlimited</span>
                            ) : (
                              allowanceText(a.amount)
                            )}
                          </td>
                          <td className="num">{amount(a.deposit, 14)} tPOT</td>
                          <td>
                            {a.ownerKind === "native" ? (
                              <button
                                type="button"
                                className="btn sm"
                                disabled={latest?.status === "sending"}
                                onClick={() => setReview(a)}
                                aria-label={`Revoke allowance on asset ${a.assetId} for ${a.delegate}`}
                              >
                                Revoke
                              </button>
                            ) : (
                              <small className="hint">
                                Revoke in MetaMask: approve(spender, 0) on the asset's ERC-20
                                precompile
                              </small>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <Provenance>
              {scan.data.assets} assets scanned at finalized block #
              {scan.data.block.toLocaleString("en-US")}.
            </Provenance>
          </>
        )}
      </Card>
      <CheckCall />
      {review && user && (
        <RevokeDialog
          key={`${review.assetId}:${review.delegate}`}
          approval={review}
          user={user}
          onClose={() => setReview(null)}
          onResult={setLatest}
        />
      )}
    </>
  );
}

function CheckCall() {
  const { user } = useApp();
  const [signer, setSigner] = useState("");
  const [hex, setHex] = useState("");
  const [request, setRequest] = useState<{ signer: string; hex: string }>();
  const check = useAsync(() => reviewCall(request!.signer, request!.hex), [request], !!request);
  const who = signer.trim() || user || "";
  return (
    <Card
      title="Check a transaction before you sign"
      testId="shield-check"
      sub="Paste the encoded call data a dApp asks you to sign (0x…). Shield decodes it with the live runtime and checks it against your real balances."
    >
      <form
        className="form-grid"
        onSubmit={(ev) => {
          ev.preventDefault();
          if (!check.loading && who && hex.trim()) setRequest({ signer: who, hex: hex.trim() });
        }}
      >
        <label className="field">
          Signer
          <input
            className="input"
            value={signer}
            onChange={(ev) => {
              setRequest(undefined);
              setSigner(ev.target.value);
            }}
            placeholder={user ?? "SS58 address"}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <label className="field wide">
          Call data
          <textarea
            className="input mono"
            value={hex}
            onChange={(ev) => {
              setRequest(undefined);
              setHex(ev.target.value);
            }}
            rows={3}
            placeholder="0x4103…"
            spellCheck={false}
          />
        </label>
        <div className="form-actions">
          <button
            type="submit"
            className="btn primary"
            disabled={check.loading || !who || !hex.trim()}
          >
            {check.loading ? "Checking…" : "Check call"}
          </button>
        </div>
      </form>
      <Err e={check.error} />
      {check.loading && <Loading label="Decoding and reading balances…" />}
      {check.data && <ReviewView r={check.data} />}
    </Card>
  );
}

const DECISION = {
  allow: { tone: "ok", text: "No supported check failed" },
  warn: { tone: "warn", text: "Review the warnings before signing" },
  block: { tone: "danger", text: "Shield would not sign this" },
} as const;

function ReviewView({ r }: { r: CallReview }) {
  const d = DECISION[r.analysis.decision];
  return (
    <div className="review" data-testid="shield-review" data-decision={r.analysis.decision}>
      <Notice tone={d.tone}>
        <b>{d.text}.</b> {r.decoded.pallet}.{r.decoded.method}
      </Notice>
      {r.analysis.findings.length > 0 && (
        <ul className="findings">
          {r.analysis.findings.map((f, i) => (
            <li key={i} className={`finding sev-${f.severity}`}>
              <span
                className={`pill ${f.severity === "block" ? "pill-risk-high" : f.severity === "warning" ? "pill-risk-medium" : ""}`}
              >
                {f.severity}
              </span>{" "}
              {f.message}
            </li>
          ))}
        </ul>
      )}
      {r.analysis.effects.map((ef, i) => (
        <ul key={i} className="kv">
          <li>
            <span>Does</span>
            <b>{ef.purpose}</b>
          </li>
          {ef.spends.map((s, j) => (
            <li key={`s${j}`}>
              <span>Spends</span>
              <b>
                {s.asset === "native" ? `${amount(s.amount, 14)} tPOT` : `${s.amount} ${s.asset}`}
              </b>
            </li>
          ))}
          {ef.minReceives.map((s, j) => (
            <li key={`m${j}`}>
              <span>Receives at least</span>
              <b>
                {s.asset === "native" ? `${amount(s.amount, 14)} tPOT` : `${s.amount} ${s.asset}`}
              </b>
            </li>
          ))}
          {ef.recipients.map((x) => (
            <li key={x}>
              <span>Recipient</span>
              <code title={x}>{short(x)}</code>
            </li>
          ))}
        </ul>
      ))}
      <Provenance>
        Network fee ≈ {amount(r.fee, 14, 6)} tPOT · nonce {r.nonce} · block #
        {r.block.toLocaleString("en-US")}. {r.analysis.disclaimer}
      </Provenance>
    </div>
  );
}

function RevokeStatus({ result }: { result: RevokeResult }) {
  return (
    <Notice tone={result.status === "unknown" ? "warn" : "info"}>
      <div role="status">
        {result.status === "sending"
          ? "Sending the revoke. Closing this window won’t cancel it."
          : result.status === "unknown"
            ? "Submission outcome unknown. Check the transaction before trying again."
            : "Revoke submitted. Rescan after finalization to confirm the allowance is gone."}
        <p>
          <code>{result.hash}</code>
        </p>
      </div>
    </Notice>
  );
}

function RevokeDialog({
  approval,
  user,
  onClose,
  onResult,
}: {
  approval: OwnedApproval;
  user: string;
  onClose: () => void;
  onResult: (result: RevokeResult) => void;
}) {
  const check = useAsync(() => reviewRevoke(user, approval), [user, approval]);
  const [walletOpen, setWalletOpen] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<RevokeResult>();
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);
  const review = check.data;
  const ready =
    review &&
    review.signer === user &&
    review.approval === approval &&
    review.analysis.decision !== "block" &&
    !check.loading &&
    !error;
  const sign = async () => {
    if (!ready || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setWalletOpen(true);
    // Keep the hash on Shield even when the dialog closes during the node response.
    let attempted: Hex | undefined;
    const report = (receipt: RevokeResult) => {
      setResult(receipt);
      onResult(receipt);
    };
    try {
      const signer = await payloadSigner(user);
      controller.signal.throwIfAborted();
      const hash = await submitRevoke(user, review, signer, controller.signal, (hash) => {
        attempted = hash;
        report({ hash, status: "sending" });
      });
      report({ hash, status: "submitted" });
    } catch (x) {
      if (attempted) report({ hash: attempted, status: "unknown" });
      else if (!controller.signal.aborted) setError(errText(x));
    } finally {
      pending.current = null;
      setWalletOpen(false);
    }
  };
  return (
    <Dialog open onClose={onClose} title="Revoke allowance" wide>
      <div data-testid="revoke-dialog">
        <p>
          Remove the allowance granted by <code title={user}>{short(user)}</code> to{" "}
          <code title={approval.delegate}>{short(approval.delegate)}</code> on asset{" "}
          {approval.assetId}. If finalized, the {amount(approval.deposit, 14)} tPOT deposit returns
          to your account.
        </p>
        {check.loading && <Loading label="Building and checking the revoke…" />}
        {review && !error && !result && <ReviewView r={review} />}
        <Err e={check.error ?? error} retry={check.error ? check.reload : undefined} />
        {result && <RevokeStatus result={result} />}
        {walletOpen && !result && (
          <Notice>
            Closing this review discards any pending signature. Dismiss the request in your wallet
            too.
          </Notice>
        )}
        <div className="form-actions">
          {result || error ? (
            <button type="button" className="btn primary" onClick={onClose}>
              {result ? "Done" : "Close review"}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="btn primary"
                disabled={!ready || walletOpen}
                onClick={() => void sign()}
              >
                {walletOpen ? "Waiting for your wallet…" : "Review in wallet and sign"}
              </button>
              <button type="button" className="btn ghost" onClick={onClose}>
                {walletOpen ? "Discard request" : "Cancel"}
              </button>
            </>
          )}
        </div>
      </div>
    </Dialog>
  );
}

export default Shield;
