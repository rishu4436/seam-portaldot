import { useSubmissions } from "../SubmissionProvider";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { errText, useApp } from "../ctx";
import { useAsync } from "../hooks";
import { amount, parseAmount, short, units } from "../format";
import {
  checkSubmission,
  commissionText,
  daysPerEra,
  loadEarn,
  pointsForAmount,
  reviewEarn,
  submitEarn,
  unlockText,
  type EarnAction,
  type EarnData,
  type EarnPool,
  type EarnReview,
  type EarnSubmission,
} from "../earn";
import { payloadSigner } from "../wallet";
import { Card, Dialog, Err, Loading, Notice, PageHead, Provenance, Stat } from "../ui";

const tpot = (v: string | bigint, f = 4) => amount(v, 14, f) + " tPOT";
const days = (o: EarnData["overview"]) =>
  o.bondingDays === null ? null : Math.round(o.bondingDays);

export function Earn() {
  // Never carry an account's loaded position, timers or open review over to another account.
  const { user } = useApp();
  return <AccountEarn key={user} />;
}

function AccountEarn() {
  const { user, openWallet } = useApp();
  const [act, setAct] = useState<Intent | null>(null);
  const close = useCallback(() => setAct(null), []);
  const { earn: latest, setEarn: setLatest } = useSubmissions();
  const submission = useSubmission(latest);
  const q = useAsync(() => loadEarn(user, true), [user]);
  const reload = q.reload;
  useEffect(() => {
    if (!latest || latest.status === "sending") return;
    const timers = [12_000, 30_000].map((ms) => setTimeout(reload, ms));
    return () => timers.forEach(clearTimeout);
  }, [latest, reload]);
  const d = q.data;
  const m = d?.position?.member ?? null;
  const ready = !!user && !!d?.position && !q.loading && !q.error && latest?.status !== "sending";
  return (
    <>
      <PageHead title="Earn" status="testnet">
        Stake testnet tPOT in a nomination pool. Compare commission before joining. The chain
        reports claimable rewards but publishes no APY.
      </PageHead>
      {d && (
        <Notice tone="warn">
          <b>
            Unbonding takes {d.overview.bondingEras} eras
            {days(d.overview) !== null && <> (about {days(d.overview)} days)</>}.
          </b>{" "}
          You cannot cancel unbonding. Funds earn no rewards and stay locked until the wait ends.
        </Notice>
      )}
      <Card
        title="Your position"
        testId="earn-position"
        actions={
          <button type="button" className="btn ghost sm" disabled={q.loading} onClick={q.reload}>
            Refresh
          </button>
        }
      >
        {(!act || !d) && submission}
        {!user && (
          <div className="empty">
            <p className="empty-title">Connect a Polkadot wallet to see your position</p>
            <button type="button" className="btn primary" onClick={openWallet}>
              Connect wallet
            </button>
          </div>
        )}
        <Err e={q.error} retry={q.reload} />
        {q.loading && <Loading label="Reading nomination pools from Portaldot V3…" />}
        {user && d && !m && (
          <Notice tone="info">
            This account is not in a pool. Pick one below to join with at least{" "}
            {tpot(d.overview.minJoinBond)}.
            {d.position?.wallet && <> Free balance {tpot(d.position.wallet.free)}.</>}
          </Notice>
        )}
        {d && m && d.position && (
          <>
            <div className="grid stats">
              <Stat label="Pool" value={"#" + m.poolId} testId="earn-pool" />
              <Stat
                label="Bonded"
                value={tpot(m.bonded)}
                hint={m.points + " pool points"}
                testId="earn-bonded"
              />
              <Stat label="Rewards to claim" value={tpot(m.claimable)} testId="earn-claimable" />
              <Stat
                label="Free balance"
                value={d.position.wallet ? tpot(d.position.wallet.free) : "—"}
                testId="earn-free"
              />
            </div>
            {BigInt(m.points) === 0n && m.chunks.length > 0 && (
              <Notice tone="info">
                You have unbonded everything from pool #{m.poolId}. Withdraw when your funds unlock.
                You can join a pool again after that.
              </Notice>
            )}
            <div className="form-actions" role="group" aria-label="Position actions">
              <button
                type="button"
                className="btn primary"
                disabled={!ready || BigInt(m.points) === 0n}
                onClick={() => setAct({ kind: "bond_extra", poolId: m.poolId })}
              >
                Add to my stake
              </button>
              <button
                type="button"
                className="btn"
                disabled={!ready || BigInt(m.claimable) === 0n}
                onClick={() => setAct({ kind: "claim_payout", poolId: m.poolId })}
              >
                Claim rewards
              </button>
              <button
                type="button"
                className="btn"
                disabled={!ready || BigInt(m.claimable) === 0n}
                onClick={() => setAct({ kind: "compound", poolId: m.poolId })}
              >
                Compound rewards
              </button>
              <button
                type="button"
                className="btn"
                disabled={!ready || BigInt(m.points) === 0n}
                onClick={() => setAct({ kind: "unbond", poolId: m.poolId })}
              >
                Unbond
              </button>
              <button
                type="button"
                className="btn"
                disabled={!ready || !m.chunks.some((c) => c.withdrawable)}
                onClick={() => setAct({ kind: "withdraw_unbonded", poolId: m.poolId })}
              >
                Withdraw unlocked
              </button>
            </div>
            <h3>Unbonding</h3>
            {!m.chunks.length ? (
              <p className="hint">Nothing is unbonding.</p>
            ) : (
              <div className="table-wrap">
                <table data-testid="earn-chunks">
                  <thead>
                    <tr>
                      <th scope="col">Amount</th>
                      <th scope="col">Unlock era</th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {m.chunks.map((c) => (
                      <tr key={c.era} data-chunk={c.withdrawable ? "unlocked" : "locked"}>
                        <td>{tpot(c.balance)}</td>
                        <td>{c.era}</td>
                        <td>{unlockText(c.era, d.overview.currentEra, d.overview)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </Card>
      <Card
        title="Nomination pools"
        testId="earn-pools"
        sub="Commission is the share of rewards the pool keeps. A pool charging 100% leaves members no rewards."
      >
        {d && (
          <>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Pool</th>
                    <th scope="col">State</th>
                    <th scope="col" className="num">
                      Members
                    </th>
                    <th scope="col" className="num">
                      Bonded
                    </th>
                    <th scope="col" className="num">
                      Commission
                    </th>
                    <th scope="col">
                      <span className="sr-only">Action</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {d.overview.pools.map((p) => (
                    <PoolRow
                      key={p.id}
                      p={p}
                      canJoin={!!user && !m}
                      disabled={!ready}
                      onJoin={() => setAct({ kind: "join", poolId: p.id })}
                    />
                  ))}
                </tbody>
              </table>
            </div>
            {!d.overview.pools.length && <p className="hint">The chain has no nomination pools.</p>}
            <Provenance>
              Read at finalized block #{d.overview.block.number.toLocaleString("en-US")} · minimum
              to join {tpot(d.overview.minJoinBond)} · one era ≈{" "}
              {daysPerEra(d.overview) !== null
                ? daysPerEra(d.overview)!.toFixed(2) + " days"
                : "n/a"}
              {!d.overview.complete && " · more pools exist than are shown"}.
            </Provenance>
          </>
        )}
      </Card>
      {d && act && user && (
        <EarnDialog
          key={act.kind + ":" + act.poolId}
          user={user}
          intent={act}
          data={d}
          submission={submission}
          onClose={close}
          onResult={setLatest}
        />
      )}
    </>
  );
}

/** Keep a checked result when the user dismisses the modal and returns to their position. */
function useSubmission(tx?: EarnSubmission) {
  const [checking, setChecking] = useState<EarnSubmission>();
  const result = useAsync(() => checkSubmission(tx!), [tx], !!tx && checking === tx);
  if (!tx) return null;
  const found = result.data;
  const sending = tx.status === "sending";
  return (
    <Notice
      tone={found ? (found.success ? "ok" : "danger") : tx.status === "unknown" ? "warn" : "info"}
    >
      <div role="status">
        <b>
          {found ? (
            <>
              Finalized in block #{found.blockNumber.toLocaleString("en-US")} ·{" "}
              {found.success ? "Succeeded" : "Failed"}
            </>
          ) : sending ? (
            "Sending your transaction. Closing this review won’t cancel it."
          ) : tx.status === "submitted" ? (
            "Submitted once. Awaiting confirmation."
          ) : (
            "Submission outcome unknown."
          )}
        </b>
        {found?.dispatchError && <p>{found.dispatchError}</p>}
        <p>
          Transaction hash <code>{tx.hash}</code>
        </p>
        {!found && !sending && (
          <p>
            {result.data === null && "No match in the finalized blocks checked. "}
            Save the hash and check the result before signing again.
          </p>
        )}
      </div>
      <Err e={result.error} />
      {!found && !sending && (
        <button
          className="btn sm"
          type="button"
          disabled={result.loading}
          onClick={() => (checking === tx ? void result.reload() : setChecking(tx))}
        >
          {result.loading ? "Checking finalized blocks…" : "Check transaction"}
        </button>
      )}
    </Notice>
  );
}

function PoolRow({
  p,
  canJoin,
  disabled,
  onJoin,
}: {
  p: EarnPool;
  canJoin: boolean;
  disabled: boolean;
  onJoin: () => void;
}) {
  return (
    <tr data-pool={p.id}>
      <td>
        <b>#{p.id}</b> {p.name && <span className="hint">{p.name}</span>}
      </td>
      <td>
        <span className={"pill" + (p.state === "Open" ? "" : " pill-risk-medium")}>{p.state}</span>
      </td>
      <td className="num" data-label="Members">
        {p.memberCount}
        {p.maxMembers !== null && " / " + p.maxMembers}
      </td>
      <td className="num" data-label="Bonded">
        {tpot(p.bonded, 2)}
      </td>
      <td className="num" data-label="Commission">
        {commissionText(p.commissionPpb)}
        {p.commissionPpb !== null && p.commissionPpb >= 500_000_000 && (
          <small className="pill pill-risk-medium">
            {p.commissionPpb === 1_000_000_000 ? "No member rewards" : "High fee"}
          </small>
        )}
      </td>
      <td>
        {canJoin && p.state === "Open" && (
          <button
            type="button"
            className="btn sm"
            disabled={disabled}
            onClick={onJoin}
            aria-label={"Join pool " + p.id}
          >
            Join
          </button>
        )}
      </td>
    </tr>
  );
}

interface Intent {
  kind: EarnAction["kind"];
  poolId: number;
}
const TITLE: Record<EarnAction["kind"], string> = {
  join: "Join a pool",
  bond_extra: "Add to your stake",
  compound: "Compound rewards",
  claim_payout: "Claim rewards",
  unbond: "Unbond",
  withdraw_unbonded: "Withdraw unlocked funds",
};
const NEEDS_AMOUNT = new Set<EarnAction["kind"]>(["join", "bond_extra", "unbond"]);

function EarnDialog({
  user,
  intent,
  data,
  submission,
  onClose,
  onResult,
}: {
  user: string;
  intent: Intent;
  data: EarnData;
  submission: ReactNode;
  onClose: () => void;
  onResult: (tx: EarnSubmission) => void;
}) {
  const [text, setText] = useState(() =>
    intent.kind === "join" ? units(data.overview.minJoinBond, 14) : "",
  );
  const [reviewed, setReviewed] = useState<EarnReview>();
  const [e, setE] = useState<string>();
  const [stage, setStage] = useState<"idle" | "checking" | "wallet" | "sending" | "done">("idle");
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);
  const broadcast = stage === "sending" || stage === "done";
  const locked = stage === "wallet" || broadcast;
  const r = locked || reviewed?.snapshot === data ? reviewed : undefined;
  const edit = (next: string) => {
    if (locked) return;
    pending.current?.abort();
    setText(next);
    setReviewed(undefined);
    setE(undefined);
    setStage("idle");
  };
  const m = (r?.snapshot ?? data).position?.member ?? null;
  const parsed = useMemo((): { value: bigint } | { error: string } | null => {
    if (!NEEDS_AMOUNT.has(intent.kind) || !text.trim()) return null;
    try {
      const value = parseAmount(text, 14);
      if (value === 0n) return { error: "Enter an amount greater than zero." };
      if (intent.kind === "unbond" && m && value > BigInt(m.bonded))
        return { error: "You can unbond up to " + tpot(m.bonded, 14) + "." };
      return { value };
    } catch (x) {
      return { error: errText(x) };
    }
  }, [intent, text, m]);
  const action = (): EarnAction | null => {
    switch (intent.kind) {
      case "join":
        return parsed && "value" in parsed
          ? { kind: "join", poolId: intent.poolId, amount: parsed.value }
          : null;
      case "bond_extra":
        return parsed && "value" in parsed ? { kind: "bond_extra", amount: parsed.value } : null;
      case "unbond": {
        if (!m || !parsed || !("value" in parsed)) return null;
        return {
          kind: "unbond",
          points: pointsForAmount(parsed.value, BigInt(m.points), BigInt(m.bonded)),
        };
      }
      default:
        return { kind: intent.kind } as EarnAction;
    }
  };
  const a = action();
  const review = async () => {
    if (!a || stage !== "idle") return;
    const controller = new AbortController();
    pending.current?.abort();
    pending.current = controller;
    setStage("checking");
    setE(undefined);
    setReviewed(undefined);
    try {
      const result = await reviewEarn(user, data, a);
      if (controller.signal.aborted) return;
      if (result.poolId !== intent.poolId || result.signer !== user)
        throw new Error("Your account or pool changed. Close this review and refresh.");
      setReviewed(result);
    } catch (x) {
      if (!controller.signal.aborted) setE(errText(x));
    } finally {
      if (!controller.signal.aborted) {
        pending.current = null;
        setStage("idle");
      }
    }
  };
  const sign = async () => {
    if (!r?.check.ok || stage !== "idle" || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setE(undefined);
    setStage("wallet");
    try {
      const signer = await payloadSigner(user);
      controller.signal.throwIfAborted();
      const submitted = await submitEarn(user, r, signer, controller.signal, (tx) => {
        setStage("sending");
        onResult(tx);
      });
      // After broadcast the parent must retain the result even if the user closed the review.
      setStage("done");
      onResult(submitted);
    } catch (x) {
      if (controller.signal.aborted) return;
      setReviewed(undefined);
      setE(errText(x));
      setStage("idle");
    } finally {
      pending.current = null;
    }
  };
  const pool = (r?.snapshot ?? data).overview.pools.find((p) => p.id === intent.poolId);
  const wallet = (r?.snapshot ?? data).position?.wallet;
  const inputError = parsed && "error" in parsed ? parsed.error : undefined;
  return (
    <Dialog open onClose={onClose} title={TITLE[intent.kind]} wide>
      <div data-testid="earn-dialog">
        <p>
          Pool #{intent.poolId}
          {pool?.name ? " · " + pool.name : ""}
          {pool && <> · commission {commissionText(pool.commissionPpb)}</>}
        </p>
        {!broadcast && NEEDS_AMOUNT.has(intent.kind) && (
          <div className="field">
            <label htmlFor="earn-amount">
              {intent.kind === "unbond" ? "Amount to unbond (tPOT)" : "Amount (tPOT)"}
            </label>
            <input
              id="earn-amount"
              className="input"
              inputMode="decimal"
              aria-invalid={!!inputError}
              aria-describedby="earn-amount-hint"
              value={text}
              disabled={locked}
              onChange={(ev) => edit(ev.target.value)}
              autoComplete="off"
              data-autofocus
            />
            <small className="hint" id="earn-amount-hint" aria-live="polite">
              {inputError ||
                (intent.kind === "unbond" && m ? (
                  <>Bonded {tpot(m.bonded, 14)}</>
                ) : (
                  <>
                    {intent.kind === "join" && <>Minimum {tpot(data.overview.minJoinBond, 14)}. </>}
                    {wallet && (
                      <>
                        Spendable before fees{" "}
                        {tpot(BigInt(wallet.free) - BigInt(wallet.frozen), 14)}.
                      </>
                    )}
                  </>
                ))}
            </small>
            {intent.kind === "unbond" && m && (
              <button
                type="button"
                className="btn ghost sm"
                disabled={locked}
                onClick={() => edit(units(m.bonded, 14))}
              >
                Unbond everything ({tpot(m.bonded, 14)})
              </button>
            )}
          </div>
        )}
        {!r && stage !== "checking" && (
          <div className="form-actions">
            <button
              type="button"
              className="btn primary"
              disabled={!a || stage !== "idle"}
              onClick={() => void review()}
            >
              Check before signing
            </button>
            <button type="button" className="btn ghost" onClick={onClose}>
              Cancel
            </button>
          </div>
        )}
        {stage === "checking" && <Loading label="Building the call and checking your balance…" />}
        <Err e={e} />
        {r && (
          <div className="review" data-testid="earn-review" data-ok={r.check.ok}>
            {!locked && (
              <Notice tone={r.check.ok ? "ok" : "danger"}>
                <b>
                  {r.check.ok ? "Ready to sign." : "SEAM will not ask your wallet to sign this."}
                </b>
              </Notice>
            )}
            {broadcast && submission}
            {stage === "wallet" && (
              <Notice>
                Closing this review discards a pending signature. Dismiss the request in your wallet
                too.
              </Notice>
            )}
            {r.check.blockers.length > 0 && (
              <ul className="findings">
                {r.check.blockers.map((b) => (
                  <li key={b} className="finding sev-block">
                    <span className="pill pill-risk-high">blocked</span> {b}
                  </li>
                ))}
              </ul>
            )}
            {!broadcast && r.check.warnings.length > 0 && (
              <ul className="findings">
                {r.check.warnings.map((w) => (
                  <li key={w} className="finding sev-warning">
                    <span className="pill pill-risk-medium">read this</span> {w}
                  </li>
                ))}
              </ul>
            )}
            <ul className="kv">
              <li>
                <span>Account · Pool #{r.poolId}</span>
                <code title={r.signer}>{short(r.signer, 8, 6)}</code>
              </li>
              {"amount" in r.action && (
                <li>
                  <span>Amount to stake</span>
                  <b>{tpot(r.action.amount, 14)}</b>
                </li>
              )}
              {r.action.kind === "unbond" && parsed && "value" in parsed && (
                <li>
                  <span>Requested unbond</span>
                  <b>
                    {tpot(parsed.value, 14)} · {r.action.points.toLocaleString("en-US")} points
                  </b>
                </li>
              )}
              {(r.action.kind === "claim_payout" || r.action.kind === "compound") && m && (
                <li>
                  <span>Claimable at review</span>
                  <b>{tpot(m.claimable, 14)}</b>
                </li>
              )}
              {r.action.kind === "withdraw_unbonded" && m && (
                <li>
                  <span>Unlocked at review</span>
                  <b>
                    {tpot(
                      m.chunks.reduce(
                        (sum, chunk) => (chunk.withdrawable ? sum + BigInt(chunk.balance) : sum),
                        0n,
                      ),
                      14,
                    )}
                  </b>
                </li>
              )}
              <li>
                <span>Network fee (estimate)</span>
                <b>{tpot(r.fee, 14)}</b>
              </li>
              <li>
                <span>Deduction from free balance</span>
                <b>{tpot(r.check.spend, 14)}</b>
              </li>
              <li>
                <span>Free balance after</span>
                <b>{r.check.freeAfter === null ? "—" : tpot(r.check.freeAfter, 14)}</b>
              </li>
              <li>
                <span>Existential deposit kept free</span>
                <b>{tpot(r.snapshot.overview.existentialDeposit)}</b>
              </li>
            </ul>
            <Provenance>
              Call NominationPools.{intent.kind === "compound" ? "bond_extra" : intent.kind} · nonce{" "}
              {r.nonce} · block #{r.block.toLocaleString("en-US")}.
            </Provenance>
            {broadcast ? (
              <div className="form-actions">
                <button className="btn primary" type="button" onClick={onClose}>
                  {stage === "sending" ? "Close review" : "Done"}
                </button>
              </div>
            ) : (
              <div className="form-actions">
                <button
                  type="button"
                  className="btn primary"
                  disabled={!r.check.ok || stage !== "idle"}
                  onClick={() => void sign()}
                >
                  {stage === "wallet" ? "Waiting for your wallet…" : "Review in wallet and sign"}
                </button>
                {stage !== "wallet" && (
                  <button type="button" className="btn ghost" onClick={onClose}>
                    Cancel
                  </button>
                )}
              </div>
            )}
          </div>
        )}
        {!broadcast && (
          <small className="hint">
            Your wallet shows the exact call. SEAM verifies your signature and simulates the
            transaction before submitting it once.
          </small>
        )}
      </div>
    </Dialog>
  );
}

export default Earn;
