#!/usr/bin/env node
// Portaldot V3 TESTNET: the SEAM in-app Earn path against the real chain, with a small stake. Uses the SAME functions the
// app uses (readEarnOverview / readEarnPosition / checkEarnAction / earn*Call / prepareNativeCall / submitPreparedNativeCall):
// the signature comes from a keyring key instead of a browser wallet. Steps: refusals (no tx), bond_extra of 0.1 tPOT,
// then unbond of exactly those points. Spends two network fees (~0.02 tPOT); the 0.1 tPOT stays unbonding for ~168 days.
//   SEAM_SIGNER=<keystore> SEAM_SIGNER_PASSWORD=... node packages/chain/scripts/earn/v3-earn-app-path.mjs [--amount 10000000000000]
import { hexToU8a, u8aToHex } from "@polkadot/util";
import { loadWalletPair, saveEvidence, log } from "../kvm/lib.mjs";
import {
  checkEarnAction,
  earnBondExtraCall,
  earnJoinCall,
  earnUnbondCall,
  prepareNativeCall,
  readEarnOverview,
  readEarnPosition,
  readNativeSwapContext,
  submitPreparedNativeCall,
} from "../../dist/index.js";

const HTTP = process.env.SEAM_V3_HTTP ?? "https://test-node-v3.portaldot.dev";
let id = 0;
const send = async (method, params = []) => {
  const r = await fetch(HTTP, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(method + ": " + j.error.message);
  return j.result;
};
const arg = (k, d) => {
  const i = process.argv.indexOf("--" + k);
  return i > 0 ? process.argv[i + 1] : d;
};
const AMOUNT = BigInt(arg("amount", "10000000000000")); // 0.1 tPOT
const pair = await loadWalletPair();
const who = pair.address;
const snap = async () => {
  const ctx = await readNativeSwapContext(send);
  const [overview, position] = await Promise.all([
    readEarnOverview(send, ctx),
    readEarnPosition(send, ctx, who),
  ]);
  return { ctx, overview, position };
};
const compact = (p) => ({
  block: p.position.block.number,
  wallet: p.position.wallet,
  member: p.position.member,
});
const steps = [];
const waitFor = async (what, ok, ms = 150000) => {
  const end = Date.now() + ms;
  for (;;) {
    const s = await snap();
    if (ok(s)) return s;
    if (Date.now() > end) throw new Error("timed out waiting for " + what);
    await new Promise((r) => setTimeout(r, 6000));
  }
};
const sign = async (label, action, callHex, s) => {
  const check = checkEarnAction({
    action,
    overview: s.overview,
    position: s.position,
    fee: BigInt((await prepareNativeCall(send, who, callHex, s.ctx)).fee),
  });
  log(label, "check ok=" + check.ok, JSON.stringify(check.blockers));
  if (!check.ok)
    throw new Error(label + " refused by SEAM's own check: " + check.blockers.join("; "));
  const ctx = await readNativeSwapContext(send);
  const p = await prepareNativeCall(send, who, callHex, ctx);
  const signature = u8aToHex(pair.sign(hexToU8a(p.request.signBytesHex), { withType: true }));
  const hash = await submitPreparedNativeCall(send, p, signature);
  log(label, "submitted", hash);
  steps.push({
    label,
    call: action.kind,
    callHex,
    hash,
    fee: p.fee,
    nonce: p.nonce,
    checkWarnings: check.warnings,
  });
  return hash;
};

const before = await snap();
const mem0 = before.position.member;
if (mem0 && BigInt(mem0.points) === 0n)
  throw new Error(
    "this account is fully unbonding from pool " +
      mem0.poolId +
      ": the chain refuses bond_extra / claim (FullyUnbonding), and SEAM's check blocks it. Use a fresh account.",
  );
const POOL = Number(arg("pool", "1"));
const minJoin = BigInt(before.overview.minJoinBond);
const refusals = {
  claimNotMemberOrNoRewards: checkEarnAction({
    action: { kind: "claim_payout" },
    overview: before.overview,
    position: before.position,
    fee: 10n ** 10n,
  }),
  withdrawNothingUnlocked: checkEarnAction({
    action: { kind: "withdraw_unbonded" },
    overview: before.overview,
    position: before.position,
    fee: 10n ** 10n,
  }),
  joinBelowMinimum: checkEarnAction({
    action: { kind: "join", poolId: POOL, amount: minJoin - 1n },
    overview: before.overview,
    position: before.position,
    fee: 10n ** 10n,
  }),
};
log(
  "refusals",
  JSON.stringify(Object.fromEntries(Object.entries(refusals).map(([k, v]) => [k, v.blockers]))),
);
if (Object.values(refusals).some((r) => r.ok)) throw new Error("expected all three to be refused");
const startPoints = BigInt(mem0?.points ?? 0);
let poolId = mem0?.poolId ?? POOL;
if (!mem0) {
  await sign(
    "join",
    { kind: "join", poolId, amount: minJoin },
    earnJoinCall(before.ctx.facts, poolId, minJoin),
    before,
  );
} else {
  await sign(
    "bond_extra",
    { kind: "bond_extra", amount: AMOUNT },
    earnBondExtraCall(before.ctx.facts, { kind: "free", amount: AMOUNT }),
    before,
  );
}
const target = mem0 ? AMOUNT : minJoin;
const bonded = await waitFor(
  "bonding",
  (s) => BigInt(s.position.member?.points ?? 0) >= startPoints + target,
);
const myPoints = BigInt(bonded.position.member.points) - startPoints;
const joinTwice = checkEarnAction({
  action: { kind: "join", poolId, amount: minJoin },
  overview: bonded.overview,
  position: bonded.position,
  fee: 10n ** 10n,
});
await sign(
  "unbond",
  { kind: "unbond", points: myPoints },
  earnUnbondCall(bonded.ctx.facts, who, myPoints),
  bonded,
);
const after = await waitFor(
  "unbond",
  (s) => BigInt(s.position.member?.points ?? 0) === startPoints,
);
const unbondEra = after.overview.activeEra + after.overview.bondingEras;
const chunk = after.position.member.chunks.find((c) => c.era === unbondEra);
const afterFully =
  startPoints === 0n
    ? checkEarnAction({
        action: { kind: "bond_extra", amount: AMOUNT },
        overview: after.overview,
        position: after.position,
        fee: 10n ** 10n,
      })
    : null;
const checks = {
  bondedAmount: BigInt(bonded.position.member.bonded) - BigInt(mem0?.bonded ?? 0) === target,
  joinTwiceRefused: !joinTwice.ok,
  unbondChunkAtActiveEraPlusBonding: !!chunk && BigInt(chunk.balance) >= target,
  chunkNotWithdrawable: chunk ? chunk.withdrawable === false : false,
  fullyUnbondedBondExtraRefused: afterFully ? !afterFully.ok : true,
  refusalsHeld: Object.values(refusals).every((r) => !r.ok),
};
log("checks", JSON.stringify(checks));
saveEvidence(
  "earn-app-path",
  {
    kind: "seam3-earn-app-path",
    network: "Portaldot V3 testnet",
    specVersion: before.ctx.facts.fingerprint.specVersion,
    who,
    poolId,
    amount: target.toString(),
    note: "Same code path as the app (chain helpers), keyring signature in place of a browser wallet. Each call: SEAM check, prepareNativeCall, signature verified against the request, signed dry run, one submit.",
    before: compact(before),
    afterBond: compact(bonded),
    after: compact(after),
    steps,
    refusals: Object.fromEntries(Object.entries(refusals).map(([k, v]) => [k, v.blockers])),
    joinTwiceRefused: joinTwice.blockers,
    afterFullyUnbondedBondExtra: afterFully?.blockers ?? null,
    checks,
  },
  "earn",
);
if (!Object.values(checks).every(Boolean)) process.exit(1);
