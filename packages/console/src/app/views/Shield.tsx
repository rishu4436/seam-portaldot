import { useState } from "react";
import { decodeAddress } from "@polkadot/util-crypto";
import type { Hex } from "@seam/compiler/facts";
import { errText, useApp } from "../ctx";
import { useAsync } from "../hooks";
import { amount, short } from "../format";
import { h160OfMapped } from "../chain";
import {
  reviewCall,
  revokeCallHex,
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
  const { user, kvm, openWallet } = useApp();
  const [review, setReview] = useState<OwnedApproval | null>(null);
  const scan = useAsync(
    () => scanApprovals({ native: user, kvm: kvm?.address }),
    [user, kvm?.address],
    !!(user || kvm),
  );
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
            <button type="button" className="btn ghost sm" onClick={scan.reload}>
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
        <Err e={scan.error} retry={scan.reload} />
        {scan.loading && <Loading label="Scanning every asset on Portaldot V3…" />}
        {scan.data && (
          <>
            {!scan.data.approvals.length ? (
              <Notice tone="ok">
                No allowances found. Nobody can spend your assets on your behalf.
              </Notice>
            ) : (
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
              {scan.data.block.toLocaleString("en-US")}
              {!scan.data.complete && " · the list may be incomplete (scan limit reached)"}.
            </Provenance>
          </>
        )}
      </Card>
      <CheckCall />
      <RevokeDialog
        a={review}
        onClose={() => setReview(null)}
        onDone={() => {
          setTimeout(scan.reload, 12_000);
        }}
      />
    </>
  );
}

function CheckCall() {
  const { user } = useApp();
  const [signer, setSigner] = useState("");
  const [hex, setHex] = useState("");
  const [busy, setBusy] = useState(false);
  const [e, setE] = useState<string>();
  const [r, setR] = useState<CallReview>();
  const who = signer.trim() || user || "";
  const run = async () => {
    setBusy(true);
    setE(undefined);
    setR(undefined);
    try {
      setR(await reviewCall(who, hex));
    } catch (x) {
      setE(errText(x));
    } finally {
      setBusy(false);
    }
  };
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
          void run();
        }}
      >
        <label className="field">
          Signer
          <input
            className="input"
            value={signer}
            onChange={(ev) => setSigner(ev.target.value)}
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
            onChange={(ev) => setHex(ev.target.value)}
            rows={3}
            placeholder="0x4103…"
            spellCheck={false}
          />
        </label>
        <div className="form-actions">
          <button type="submit" className="btn primary" disabled={busy || !who || !hex.trim()}>
            {busy ? "Checking…" : "Check call"}
          </button>
        </div>
      </form>
      <Err e={e} />
      {busy && <Loading label="Decoding and reading balances…" />}
      {r && <ReviewView r={r} />}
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

function RevokeDialog({
  a,
  onClose,
  onDone,
}: {
  a: OwnedApproval | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const { user } = useApp();
  const [r, setR] = useState<CallReview>();
  const [hex, setHex] = useState<Hex>();
  const [e, setE] = useState<string>();
  const [stage, setStage] = useState<"idle" | "checking" | "wallet" | "done">("idle");
  const [tx, setTx] = useState<string>();
  const key = a ? `${a.assetId}:${a.delegate}` : "";
  useAsync(
    async () => {
      setR(undefined);
      setE(undefined);
      setTx(undefined);
      setStage("checking");
      try {
        const h = await revokeCallHex(a!);
        setHex(h);
        setR(await reviewCall(user!, h));
        setStage("idle");
      } catch (x) {
        setE(errText(x));
        setStage("idle");
      }
    },
    [key],
    !!a && !!user,
  );
  const sign = async () => {
    setE(undefined);
    setStage("wallet");
    try {
      const signer = await payloadSigner(user!);
      setTx(await submitRevoke(user!, hex!, signer));
      setStage("done");
      onDone();
    } catch (x) {
      setE(errText(x));
      setStage("idle");
    }
  };
  return (
    <Dialog open={!!a} onClose={onClose} title="Revoke allowance" wide>
      {a && (
        <div data-testid="revoke-dialog">
          <p>
            Cancels the allowance of <code>{short(a.delegate)}</code> on asset {a.assetId}. The{" "}
            {amount(a.deposit, 14)} tPOT deposit is returned to you.
          </p>
          {stage === "checking" && <Loading label="Building and checking the revoke…" />}
          {r && <ReviewView r={r} />}
          <Err e={e} />
          {tx ? (
            <Notice tone="ok">
              Submitted once. Transaction <code>{short(tx, 10, 8)}</code>. The list refreshes in a
              few seconds.
            </Notice>
          ) : (
            <div className="form-actions">
              <button
                type="button"
                className="btn primary"
                data-autofocus
                disabled={!r || r.analysis.decision === "block" || stage !== "idle"}
                onClick={() => void sign()}
              >
                {stage === "wallet" ? "Waiting for your wallet…" : "Review in wallet and sign"}
              </button>
              <button type="button" className="btn ghost" onClick={onClose}>
                Cancel
              </button>
            </div>
          )}
          <small className="hint">
            Your wallet shows the exact call. SEAM verifies the signed bytes and dry-runs them
            before submitting once; it never signs for you.
          </small>
        </div>
      )}
    </Dialog>
  );
}

export default Shield;
