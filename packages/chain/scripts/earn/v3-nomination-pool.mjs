#!/usr/bin/env node
// Portaldot V3 TESTNET: SEAM Earn via native NominationPools. Joins pool 1 with the minimum bond, verifies pool and
// staking state, then unbonds everything and verifies the unbonding schedule. Failure probes are signed dry runs.
// Bonded funds return only after Staking.BondingDuration eras (withdraw_unbonded is a later, separate step).
//   SEAM_SIGNER=<keystore> SEAM_SIGNER_PASSWORD=... node packages/chain/scripts/earn/v3-nomination-pool.mjs [--pool 1]
import {
  connectApi,
  loadWalletPair,
  log,
  saveEvidence,
  signedDryRun,
  submitFromWallet,
} from "../kvm/lib.mjs";

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const POOL = Number(arg("pool", "1"));
const api = await connectApi();
const pair = await loadWalletPair();
const O = pair.address;
const np = api.query.nominationPools;
const minJoin = (await np.minJoinBond()).toBigInt();
const bondedAccount =
  (await api.call.nominationPoolsApi?.poolAccounts?.(POOL).catch(() => null))?.[0]?.toString?.() ??
  null;
const ledgerOf = async (stash) => {
  if (!stash) return null;
  const ctrl = (await api.query.staking.bonded(stash)).unwrapOr(null);
  const l = await api.query.staking.ledger(ctrl ?? stash);
  return l.isSome ? l.unwrap().toJSON() : null;
};
const snap = async (label) => {
  const [m, p, a] = await Promise.all([
    np.poolMembers(O),
    np.bondedPools(POOL),
    api.query.system.account(O),
  ]);
  return {
    label,
    member: m.isSome ? m.unwrap().toJSON() : null,
    poolPoints: p.unwrap().points.toString(),
    poolMembers: p.unwrap().memberCounter.toNumber(),
    wallet: a.data.toJSON(),
    poolLedger: await ledgerOf(bondedAccount),
    activeEra: (await api.query.staking.activeEra()).unwrap().index.toNumber(),
  };
};
const timing = {
  bondingDurationEras: api.consts.staking.bondingDuration.toNumber(),
  sessionsPerEra: api.consts.staking.sessionsPerEra.toNumber(),
  epochDurationBlocks: api.consts.babe?.epochDuration?.toNumber?.() ?? null,
  expectedBlockTimeMs: api.consts.babe?.expectedBlockTime?.toNumber?.() ?? null,
};
if (timing.epochDurationBlocks && timing.expectedBlockTimeMs)
  timing.unbondingDays =
    (timing.bondingDurationEras *
      timing.sessionsPerEra *
      timing.epochDurationBlocks *
      timing.expectedBlockTimeMs) /
    86_400_000;
const s0 = await snap("before");
// An account stays a pool member while it has unbonding funds; a returning member re-enters with bond_extra.
const rejoin = !!s0.member;
if (rejoin && (s0.member.poolId !== POOL || BigInt(s0.member.points) !== 0n))
  throw new Error(`member of pool ${s0.member.poolId} with ${s0.member.points} points; refusing`);
const dry = async (tx) => (await signedDryRun(api, tx, pair)).outcome;
const probes = rejoin
  ? {
      joinWhileStillMember: await dry(api.tx.nominationPools.join(minJoin, POOL)),
      unbondWithZeroPoints: await dry(api.tx.nominationPools.unbond(O, 1n)),
    }
  : {
      joinBelowMin: await dry(api.tx.nominationPools.join(minJoin - 1n, POOL)),
      joinNonexistentPool: await dry(api.tx.nominationPools.join(minJoin, 999)),
      unbondWithoutMembership: await dry(api.tx.nominationPools.unbond(O, 1n)),
    };
const join = await submitFromWallet(
  api,
  pair,
  rejoin
    ? api.tx.nominationPools.bondExtra({ FreeBalance: minJoin })
    : api.tx.nominationPools.join(minJoin, POOL),
  `${rejoin ? "bond_extra (returning member)" : "join"}(pool ${POOL}, ${minJoin} planck)`,
);
const s1 = await snap("after join");
if (!rejoin)
  probes.joinTwice = (
    await signedDryRun(api, api.tx.nominationPools.join(minJoin, POOL), pair)
  ).outcome;
let pending;
try {
  pending = (await api.call.nominationPoolsApi.pendingRewards(O)).toString();
} catch (e) {
  pending = `error ${e.message}`;
}
let pointsToBalance;
try {
  pointsToBalance = (
    await api.call.nominationPoolsApi.pointsToBalance(POOL, s1.member.points)
  ).toString();
} catch (e) {
  pointsToBalance = `error ${e.message}`;
}
const unbond = await submitFromWallet(
  api,
  pair,
  api.tx.nominationPools.unbond(O, BigInt(s1.member.points)),
  "unbond(all points)",
);
const s2 = await snap("after unbond");
probes.withdrawBeforeUnlock = (
  await signedDryRun(api, api.tx.nominationPools.withdrawUnbonded(O, 0), pair)
).outcome;
const unb = s2.member?.unbondingEras ?? {};
const unlockEra = Math.max(...Object.keys(unb).map(Number));
const checks = {
  joined: join.success && s1.member?.poolId === POOL && BigInt(s1.member.points) > 0n,
  poolPointsUp: BigInt(s1.poolPoints) - BigInt(s0.poolPoints) === BigInt(s1.member.points),
  poolLedgerActiveUp:
    s0.poolLedger && s1.poolLedger
      ? BigInt(s1.poolLedger.active) - BigInt(s0.poolLedger.active) === minJoin
      : null,
  walletFreeDown: BigInt(s0.wallet.free) - BigInt(s1.wallet.free) >= minJoin,
  pointsToBalanceEqualsBond: pointsToBalance === minJoin.toString(),
  rejoin,
  unbonded: unbond.success && BigInt(s2.member.points) === 0n,
  unlockEraIsActivePlusBondingDuration: unlockEra === s2.activeEra + timing.bondingDurationEras,
  failuresRefused: Object.values(probes).every((o) => o !== "ok"),
};
log("checks", JSON.stringify(checks), "probes", JSON.stringify(probes));
saveEvidence(
  "nomination-pool",
  {
    kind: "seam3-earn-nomination-pool",
    network: "Portaldot V3 testnet",
    specVersion: api.runtimeVersion.specVersion.toNumber(),
    pool: POOL,
    bondedAccount,
    minJoinBond: minJoin.toString(),
    timing,
    pendingRewards: pending,
    pointsToBalance,
    snapshots: [s0, s1, s2],
    steps: [join, unbond],
    probes,
    unlockEra,
    checks,
    followUp: `withdraw_unbonded(${O}, 0) after era ${unlockEra}`,
  },
  "earn",
);
await api.disconnect();
