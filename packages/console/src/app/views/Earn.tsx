import { useMemo, useState } from "react";
import type { Hex } from "@seam/compiler/facts";
import { errText, useApp } from "../ctx";
import { useAsync } from "../hooks";
import { amount, parseAmount, short } from "../format";
import {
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
} from "../earn";
import { payloadSigner } from "../wallet";
import { Card, Dialog, Err, Loading, Notice, PageHead, Provenance, Stat } from "../ui";

const tpot = (v: string | bigint, f = 4) => amount(v, 14, f) + " tPOT";
const days = (o: EarnData["overview"]) =>
  o.bondingDays === null ? null : Math.round(o.bondingDays);

export function Earn() {
  const { user, openWallet } = useApp();
  const [act, setAct] = useState<Intent | null>(null);
  const q = useAsync(() => loadEarn(user), [user]);
  const d = q.data;
  const m = d?.position?.member ?? null;
  return (
    <>
      <PageHead title="Earn" status="testnet">
        Stake tPOT in a native Portaldot nomination pool and sign every step in your own wallet.
        SEAM shows only what the chain reports: it quotes no APY, because the chain publishes none.
        Rewards appear below as claimable once your pool has earned them.
      </PageHead>
      {d && (
        <Notice tone="warn">
          <b>
            Unbonding takes {d.overview.bondingEras} eras
            {days(d.overview) !== null && <> (about {days(d.overview)} days)</>}.
          </b>{" "}
          Funds you unbond earn nothing, cannot be cancelled or moved while they wait, and can only
          be withdrawn once the wait is over. Pools can charge commission on rewards.
        </Notice>
      )}
      <Card
        title="Your position"
        testId="earn-position"
        actions={
          <button type="button" className="btn ghost sm" onClick={q.reload}>
            Refresh
          </button>
        }
      >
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
                You have unbonded everything from pool #{m.poolId}. The chain does not let a fully
                unbonded member bond more or claim there: withdraw once the funds unlock, then join
                a pool again.
              </Notice>
            )}
            <div className="form-actions" role="group" aria-label="Position actions">
              <button
                type="button"
                className="btn primary"
                disabled={BigInt(m.points) === 0n}
                onClick={() => setAct({ kind: "bond_extra", poolId: m.poolId })}
              >
                Add to my stake
              </button>
              <button
                type="button"
                className="btn"
                disabled={BigInt(m.claimable) === 0n}
                onClick={() => setAct({ kind: "claim_payout", poolId: m.poolId })}
              >
                Claim rewards
              </button>
              <button
                type="button"
                className="btn"
                disabled={BigInt(m.claimable) === 0n}
                onClick={() => setAct({ kind: "compound", poolId: m.poolId })}
              >
                Compound rewards
              </button>
              <button
                type="button"
                className="btn"
                disabled={BigInt(m.points) === 0n}
                onClick={() => setAct({ kind: "unbond", poolId: m.poolId })}
              >
                Unbond
              </button>
              <button
                type="button"
                className="btn"
                disabled={!m.chunks.some((c) => c.withdrawable)}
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
        sub="Every pool on the chain right now. Bonded amounts and commission are read from chain state."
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
      {d && (
        <EarnDialog
          intent={act}
          data={d}
          onClose={() => setAct(null)}
          onDone={() => {
            setTimeout(q.reload, 12_000);
            setTimeout(q.reload, 30_000);
          }}
        />
      )}
    </>
  );
}

function PoolRow({ p, canJoin, onJoin }: { p: EarnPool; canJoin: boolean; onJoin: () => void }) {
  return (
    <tr data-pool={p.id}>
      <td>
        <b>#{p.id}</b> {p.name && <span className="hint">{p.name}</span>}
      </td>
      <td>
        <span className={"pill" + (p.state === "Open" ? "" : " pill-risk-medium")}>{p.state}</span>
      </td>
      <td className="num">
        {p.memberCount}
        {p.maxMembers !== null && " / " + p.maxMembers}
      </td>
      <td className="num">{tpot(p.bonded, 2)}</td>
      <td className="num">
        {commissionText(p.commissionPpb)}
        {p.commissionPpb !== null && p.commissionPpb >= 500_000_000 && (
          <small className="hint"> high</small>
        )}
      </td>
      <td>
        {canJoin && p.state === "Open" && (
          <button
            type="button"
            className="btn sm"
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
  intent,
  data,
  onClose,
  onDone,
}: {
  intent: Intent | null;
  data: EarnData;
  onClose: () => void;
  onDone: () => void;
}) {
  const { user } = useApp();
  const [text, setText] = useState("");
  const [r, setR] = useState<EarnReview>();
  const [e, setE] = useState<string>();
  const [stage, setStage] = useState<"idle" | "checking" | "wallet" | "done">("idle");
  const [tx, setTx] = useState<string>();
  const key = intent ? intent.kind + ":" + intent.poolId : "";
  const [lastKey, setLastKey] = useState("");
  if (key !== lastKey) {
    setLastKey(key);
    setText(
      intent?.kind === "join" ? amount(data.overview.minJoinBond, 14, 14).replace(/,/g, "") : "",
    );
    setR(undefined);
    setE(undefined);
    setTx(undefined);
    setStage("idle");
  }
  const m = data.position?.member ?? null;
  const parsed = useMemo((): { value: bigint } | { error: string } | null => {
    if (!intent || !NEEDS_AMOUNT.has(intent.kind) || !text.trim()) return null;
    try {
      return { value: parseAmount(text, 14) };
    } catch (x) {
      return { error: errText(x) };
    }
  }, [intent, text]);
  const action = (): EarnAction | null => {
    if (!intent) return null;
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
    if (!user || !a) return;
    setStage("checking");
    setE(undefined);
    setR(undefined);
    try {
      setR(await reviewEarn(user, data, a));
    } catch (x) {
      setE(errText(x));
    } finally {
      setStage("idle");
    }
  };
  const sign = async () => {
    if (!user || !r) return;
    setE(undefined);
    setStage("wallet");
    try {
      const signer = await payloadSigner(user);
      setTx(await submitEarn(user, r.callHex as Hex, signer));
      setStage("done");
      onDone();
    } catch (x) {
      setE(errText(x));
      setStage("idle");
    }
  };
  const pool = intent ? data.overview.pools.find((p) => p.id === intent.poolId) : undefined;
  return (
    <Dialog open={!!intent} onClose={onClose} title={intent ? TITLE[intent.kind] : ""} wide>
      {intent && (
        <div data-testid="earn-dialog">
          <p>
            Pool #{intent.poolId}
            {pool?.name ? " · " + pool.name : ""}
            {pool && <> · commission {commissionText(pool.commissionPpb)}</>}
          </p>
          {NEEDS_AMOUNT.has(intent.kind) && (
            <label className="field">
              {intent.kind === "unbond" ? "Amount to unbond (tPOT)" : "Amount (tPOT)"}
              <input
                className="input"
                inputMode="decimal"
                value={text}
                onChange={(ev) => {
                  setText(ev.target.value);
                  setR(undefined);
                }}
                autoComplete="off"
                data-autofocus
              />
              {parsed && "error" in parsed && <small className="hint">{parsed.error}</small>}
              {intent.kind === "unbond" && m && (
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => {
                    setText(amount(m.bonded, 14, 14).replace(/,/g, ""));
                    setR(undefined);
                  }}
                >
                  Unbond everything ({tpot(m.bonded)})
                </button>
              )}
            </label>
          )}
          {!r && stage !== "checking" && (
            <div className="form-actions">
              <button
                type="button"
                className="btn primary"
                disabled={!a || stage !== "idle" || (!!parsed && "error" in parsed)}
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
              <Notice tone={r.check.ok ? "ok" : "danger"}>
                <b>
                  {r.check.ok ? "Ready to sign." : "SEAM will not ask your wallet to sign this."}
                </b>
              </Notice>
              {r.check.blockers.length > 0 && (
                <ul className="findings">
                  {r.check.blockers.map((b) => (
                    <li key={b} className="finding sev-block">
                      <span className="pill pill-risk-high">blocked</span> {b}
                    </li>
                  ))}
                </ul>
              )}
              {r.check.warnings.length > 0 && (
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
                  <span>Network fee (estimate)</span>
                  <b>{amount(r.fee, 14, 6)} tPOT</b>
                </li>
                <li>
                  <span>Leaves your free balance</span>
                  <b>{tpot(r.check.spend, 6)}</b>
                </li>
                <li>
                  <span>Free balance after</span>
                  <b>{r.check.freeAfter === null ? "—" : tpot(r.check.freeAfter, 6)}</b>
                </li>
                <li>
                  <span>Existential deposit kept free</span>
                  <b>{tpot(data.overview.existentialDeposit)}</b>
                </li>
              </ul>
              <Provenance>
                Call NominationPools.{intent.kind === "compound" ? "bond_extra" : intent.kind} ·
                nonce {r.nonce} · block #{r.block.toLocaleString("en-US")}.
              </Provenance>
              {tx ? (
                <Notice tone="ok">
                  Submitted once. Transaction <code>{short(tx, 10, 8)}</code>. Your position
                  refreshes in a few seconds.
                </Notice>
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
                  <button type="button" className="btn ghost" onClick={onClose}>
                    Cancel
                  </button>
                </div>
              )}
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

export default Earn;
