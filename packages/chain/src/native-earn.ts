/**
 * Browser-safe native Earn helpers: Portaldot V3 nomination pools (native staking). Reads pools and a member's position
 * from finalized chain state, builds the five member calls (join, bond_extra, claim_payout, unbond, withdraw_unbonded),
 * and checks a call against the signer's real balance before the wallet is asked. Nothing here signs or invents a yield:
 * every figure is read from the chain, and the signature always comes from the user's wallet (see native-approvals.ts
 * prepareNativeCall / submitPreparedNativeCall).
 */
import { hexToU8a, u8aToHex } from "@polkadot/util";
import { decodeAddress, encodeAddress } from "@polkadot/util-crypto";
import type { Hex, RuntimeFacts } from "@seam/compiler/facts";
import { decodeRuntime, storageKey } from "./runtime.js";
import { metadataLayoutHash } from "./metadata-layout.js";
import { decodeNativeCall } from "./native-approvals.js";
import { NATIVE_SWAP_REVIEWED, type NativeSwapContext } from "./native-swap.js";
import { V3_RPC_IDENTITY } from "./resilient-rpc.js";
import { readStorageValue, type StorageEntryLoose } from "./storage-read.js";
import { clientFromSend, type RpcSend } from "./rpc-core.js";

const need: (c: unknown, m: string) => asserts c = (c, m) => {
  if (!c) throw new Error(m);
};

/** At most this many pools are read (the runtime allows 16 today). */
export const EARN_POOL_LIMIT = 64;
/** Network fee ceiling for any Earn call: 1 tPOT (14 decimals). */
export const EARN_FEE_LIMIT = 10n ** 14n;
/** Commission at or above this share (parts per billion) of staking rewards triggers a warning. */
export const EARN_HIGH_COMMISSION_PPB = 500_000_000;

export type EarnPoolState = "Open" | "Blocked" | "Destroying";
export interface EarnPool {
  id: number;
  state: EarnPoolState;
  /** UTF-8 name set by the pool root, if any (untrusted text). */
  name: string | null;
  memberCount: number;
  /** Per-pool member cap; null when the runtime sets none. */
  maxMembers: number | null;
  points: string;
  /** Active bonded balance (planck): the runtime's own points-to-balance of the pool's points. */
  bonded: string;
  /** Current commission in parts per billion (1e9 = 100%); null when none is set. */
  commissionPpb: number | null;
  /** Maximum commission the pool root may set (ppb); null when unrestricted. */
  commissionMaxPpb: number | null;
  /** Account the pool bonds from (derived from the pallet id; checked against the runtime). */
  bondedAccount: string;
}
export interface EarnOverview {
  block: NativeSwapContext["block"];
  pools: EarnPool[];
  /** False when more pools exist than were read. */
  complete: boolean;
  /** Minimum amount to join a pool (planck). */
  minJoinBond: string;
  /** Eras between unbond and withdraw. */
  bondingEras: number;
  /** Real-time length of the unbonding period, derived from chain constants; null if a constant is missing. */
  bondingDays: number | null;
  activeEra: number | null;
  currentEra: number | null;
  existentialDeposit: string;
  maxUnbondingChunks: number | null;
}
export interface EarnChunk {
  /** Era at which the chunk unlocks (withdrawable once the current era reaches it). */
  era: number;
  points: string;
  /** Balance the chunk is worth, from the pool's sub-pool accounting. */
  balance: string;
  withdrawable: boolean;
}
export interface EarnPosition {
  block: NativeSwapContext["block"];
  who: string;
  wallet: { free: string; reserved: string; frozen: string } | null;
  /** Null when the account is not a pool member. */
  member: null | {
    poolId: number;
    points: string;
    /** Active bonded balance of those points. */
    bonded: string;
    /** Unclaimed rewards read from the runtime. */
    claimable: string;
    chunks: EarnChunk[];
    /** Slashing spans the pool's stash has, for withdraw_unbonded. */
    slashingSpans: number;
  };
}

type Codec = { toJSON(): unknown; toU8a(bare?: boolean): Uint8Array; toBigInt?(): bigint };
type Entry = StorageEntryLoose & { keyPrefix(): Uint8Array };

function reviewedRuntime(facts: RuntimeFacts) {
  const fp = facts.fingerprint;
  need(
    fp.genesisHash === V3_RPC_IDENTITY.genesisHash &&
      fp.specName === V3_RPC_IDENTITY.specName &&
      Object.hasOwn(NATIVE_SWAP_REVIEWED, fp.specVersion) &&
      fp.tokenDecimals === 14 &&
      fp.tokenSymbol === "tPOT",
    "Earn needs a reviewed Portaldot V3 testnet runtime (spec " +
      Object.keys(NATIVE_SWAP_REVIEWED).join(" or ") +
      "). Nothing is shown or signed on an unreviewed runtime.",
  );
  need(
    metadataLayoutHash(facts.source.metadataHex) === NATIVE_SWAP_REVIEWED[fp.specVersion],
    "The runtime layout differs from the reviewed V3 layout. A new review is required.",
  );
  const rt = decodeRuntime(facts);
  const pallet = rt.metadata.asLatest.pallets.find((p) => p.name.toString() === "NominationPools");
  need(pallet?.calls.isSome, "This runtime has no nomination pools.");
  const variants = rt.registry.lookup.getSiType(pallet.calls.unwrap().type).def.asVariant.variants;
  const layout = (name: string, args: string) => {
    const v = variants.find((x) => x.name.toString() === name);
    need(
      v && v.fields.map((f) => f.name.toString()).join(",") === args,
      "The nomination pool call layout changed (" + name + "). A new review is required.",
    );
  };
  layout("join", "amount,pool_id");
  layout("bond_extra", "extra");
  layout("claim_payout", "");
  layout("unbond", "member_account,unbonding_points");
  layout("withdraw_unbonded", "member_account,num_slashing_spans");
  return rt;
}

const entryOf = (facts: RuntimeFacts, section: string, name: string): Entry => {
  const e = (
    reviewedRuntime(facts).decorated().query as unknown as Record<string, Record<string, Entry>>
  )[section]?.[name];
  need(e, "Missing " + section + "." + name + " storage.");
  return e;
};
async function read(
  send: RpcSend,
  ctx: NativeSwapContext,
  section: string,
  name: string,
  args: unknown[] = [],
): Promise<Codec | null> {
  return (await readStorageValue(
    clientFromSend(send),
    ctx.facts,
    entryOf(ctx.facts, section, name),
    args,
    ctx.block.hash,
  )) as unknown as Codec | null;
}
const big = (v: unknown): bigint => {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === "string" && /^(0x[0-9a-fA-F]+|\d+)$/.test(v)) return BigInt(v);
  throw new Error("Unexpected number in chain data.");
};
const small = (v: unknown): number => {
  const n = big(v);
  need(n <= BigInt(Number.MAX_SAFE_INTEGER), "Chain number too large.");
  return Number(n);
};
type Json = Record<string, unknown>;
const json = (c: Codec | null): Json | null => (c ? (c.toJSON() as Json) : null);

/** Nomination pool accounts: "modl" + PalletId + (account type, pool id LE) zero-padded to 32 bytes. Type 0 = bonded, 1 = reward. */
export function poolAccount(
  facts: RuntimeFacts,
  poolId: number,
  kind: "bonded" | "reward",
): string {
  need(Number.isSafeInteger(poolId) && poolId > 0 && poolId < 2 ** 32, "Invalid pool id.");
  const consts = reviewedRuntime(facts).decorated().consts as unknown as {
    nominationPools: { palletId: { toU8a(): Uint8Array } };
  };
  const id = consts.nominationPools.palletId.toU8a();
  need(id.length === 8, "Unexpected pallet id.");
  const out = new Uint8Array(32);
  out.set(new TextEncoder().encode("modl"), 0);
  out.set(id, 4);
  out[12] = kind === "bonded" ? 0 : 1;
  new DataView(out.buffer).setUint32(13, poolId, true);
  return encodeAddress(out, 42);
}

async function runtimeApi(
  send: RpcSend,
  ctx: NativeSwapContext,
  method: string,
  input: Uint8Array,
): Promise<bigint> {
  const rt = decodeRuntime(ctx.facts);
  const raw = await send("state_call", [
    "NominationPoolsApi_" + method,
    u8aToHex(input),
    ctx.block.hash,
  ]);
  need(
    typeof raw === "string" && /^0x([0-9a-f]{2})+$/i.test(raw),
    "NominationPoolsApi_" + method + " is unavailable.",
  );
  const v = rt.registry.createType("u128", hexToU8a(raw));
  need(v.encodedLength === (raw.length - 2) / 2, "Unexpected NominationPoolsApi answer.");
  return v.toBigInt();
}
function u32le(n: number) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}
function u128le(n: bigint) {
  need(n >= 0n && n < 2n ** 128n, "Value out of range.");
  const b = new Uint8Array(16);
  for (let i = 0; i < 16; i++) b[i] = Number((n >> BigInt(8 * i)) & 0xffn);
  return b;
}
const pointsToBalance = (send: RpcSend, ctx: NativeSwapContext, poolId: number, points: bigint) =>
  points === 0n
    ? Promise.resolve(0n)
    : runtimeApi(
        send,
        ctx,
        "points_to_balance",
        Uint8Array.from([...u32le(poolId), ...u128le(points)]),
      );
const accountBytes = (who: string) => {
  const b = decodeAddress(who);
  need(b.length === 32, "A native AccountId32 address is required.");
  return b;
};

function textOf(bytes: Uint8Array | null): string | null {
  if (!bytes?.length) return null;
  try {
    const s = new TextDecoder("utf-8", { fatal: true }).decode(bytes.slice(0, 128));
    // eslint-disable-next-line no-control-regex -- strip control characters from untrusted text
    return s.replace(/[\u0000-\u001f\u007f]/g, "").trim() || null;
  } catch {
    return null;
  }
}

const perbill = (v: unknown) => {
  const n = small(v);
  need(n <= 1_000_000_000, "Invalid commission.");
  return n;
};

/** Reads every nomination pool (up to EARN_POOL_LIMIT) at the context block. Any failed read fails the whole call. */
export async function readEarnOverview(
  send: RpcSend,
  ctx: NativeSwapContext,
): Promise<EarnOverview> {
  const rt = reviewedRuntime(ctx.facts);
  const pools = entryOf(ctx.facts, "nominationPools", "bondedPools");
  const prefix = u8aToHex(pools.keyPrefix());
  const keys = (await send("state_getKeysPaged", [
    prefix,
    EARN_POOL_LIMIT + 1,
    null,
    ctx.block.hash,
  ])) as string[];
  need(Array.isArray(keys), "Invalid pool key page.");
  const ids = keys.slice(0, EARN_POOL_LIMIT).map((k) => {
    need(
      k.startsWith(prefix) && k.length === prefix.length + 2 * (8 + 4),
      "Unexpected pool key layout.",
    );
    const id = Number.parseInt(k.slice(-8).match(/../g)!.reverse().join(""), 16);
    need(storageKey(pools, id).toLowerCase() === k.toLowerCase(), "Pool key did not round-trip.");
    return id;
  });
  const [minJoin, perPool, active, current] = await Promise.all([
    read(send, ctx, "nominationPools", "minJoinBond"),
    read(send, ctx, "nominationPools", "maxPoolMembersPerPool"),
    read(send, ctx, "staking", "activeEra"),
    read(send, ctx, "staking", "currentEra"),
  ]);
  need(minJoin, "The minimum join bond could not be read.");
  const maxMembers = perPool ? small(perPool.toJSON()) : null;
  const out: EarnPool[] = [];
  const one = async (id: number) => {
    const [p, meta] = await Promise.all([
      read(send, ctx, "nominationPools", "bondedPools", [id]),
      read(send, ctx, "nominationPools", "metadata", [id]),
    ]);
    need(p, "Pool " + id + " disappeared while reading.");
    const j = json(p)!;
    const commission = (j.commission ?? {}) as Json;
    const cur = commission.current as unknown[] | null | undefined;
    const state = String(j.state);
    need(state === "Open" || state === "Blocked" || state === "Destroying", "Unknown pool state.");
    const points = big(j.points);
    out.push({
      id,
      state,
      name: textOf(meta ? meta.toU8a(true) : null),
      memberCount: small(j.memberCounter),
      maxMembers,
      points: points.toString(),
      bonded: (await pointsToBalance(send, ctx, id, points)).toString(),
      commissionPpb: Array.isArray(cur) ? perbill(cur[0]) : null,
      commissionMaxPpb: commission.max == null ? null : perbill(commission.max),
      bondedAccount: poolAccount(ctx.facts, id, "bonded"),
    });
  };
  for (let i = 0; i < ids.length; i += 4) await Promise.all(ids.slice(i, i + 4).map(one));
  out.sort((a, b) => a.id - b.id);
  const consts = rt.decorated().consts as unknown as Record<
    string,
    Record<string, { toString(): string } | undefined> | undefined
  >;
  const c = (s: string, n: string) => consts[s]?.[n];
  const eras = small(c("staking", "bondingDuration")?.toString());
  const sessions = c("staking", "sessionsPerEra")
    ? small(c("staking", "sessionsPerEra")!.toString())
    : null;
  const epoch = c("babe", "epochDuration") ? small(c("babe", "epochDuration")!.toString()) : null;
  const blockMs = c("babe", "expectedBlockTime")
    ? small(c("babe", "expectedBlockTime")!.toString())
    : null;
  const ed = c("balances", "existentialDeposit");
  need(ed, "The existential deposit could not be read.");
  const eraOf = (v: Codec | null) => {
    const j = json(v);
    return j && typeof j === "object" ? small(j.index ?? j) : v ? small(v.toJSON()) : null;
  };
  return {
    block: ctx.block,
    pools: out,
    complete: keys.length <= EARN_POOL_LIMIT,
    minJoinBond: big(minJoin.toJSON()).toString(),
    bondingEras: eras,
    bondingDays:
      sessions && epoch && blockMs ? (eras * sessions * epoch * blockMs) / 86_400_000 : null,
    activeEra: eraOf(active),
    currentEra: eraOf(current),
    existentialDeposit: big(ed.toString()).toString(),
    maxUnbondingChunks: c("nominationPools", "maxUnbonding")
      ? small(c("nominationPools", "maxUnbonding")!.toString())
      : null,
  };
}

/** Reads one account's pool membership, unbonding chunks (with eras), claimable rewards and wallet balances. */
export async function readEarnPosition(
  send: RpcSend,
  ctx: NativeSwapContext,
  who: string,
): Promise<EarnPosition> {
  const addr = encodeAddress(accountBytes(who), 42);
  const [m, acct, currentEra] = await Promise.all([
    read(send, ctx, "nominationPools", "poolMembers", [addr]),
    read(send, ctx, "system", "account", [addr]),
    read(send, ctx, "staking", "currentEra"),
  ]);
  const a = json(acct) as { data?: Json } | null;
  const wallet = a?.data
    ? {
        free: big(a.data.free).toString(),
        reserved: big(a.data.reserved).toString(),
        frozen: big(a.data.frozen ?? a.data.miscFrozen ?? 0).toString(),
      }
    : null;
  if (!m) return { block: ctx.block, who: addr, wallet, member: null };
  const mj = json(m)!;
  const poolId = small(mj.poolId);
  const points = big(mj.points);
  const era = currentEra ? small(currentEra.toJSON()) : null;
  need(era !== null, "The current era could not be read.");
  const [pool, subs, claimable, bonded, stashSpans] = await Promise.all([
    read(send, ctx, "nominationPools", "bondedPools", [poolId]),
    read(send, ctx, "nominationPools", "subPoolsStorage", [poolId]),
    runtimeApi(send, ctx, "pending_rewards", accountBytes(addr)),
    pointsToBalance(send, ctx, poolId, points),
    read(send, ctx, "staking", "slashingSpans", [poolAccount(ctx.facts, poolId, "bonded")]),
  ]);
  need(pool, "The member's pool could not be read.");
  const sj = json(subs) as { noEra?: Json; withEra?: Record<string, Json> } | null;
  const chunks: EarnChunk[] = [];
  const unb = (mj.unbondingEras ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(unb)) {
    const e = Number(k);
    need(Number.isSafeInteger(e), "Invalid unbonding era.");
    const p = big(v);
    const sub = sj?.withEra?.[k] ?? sj?.noEra;
    need(sub, "The pool's unbonding accounting is missing for era " + e + ".");
    const sp = big(sub.points);
    chunks.push({
      era: e,
      points: p.toString(),
      balance: (sp === 0n ? 0n : (p * big(sub.balance)) / sp).toString(),
      withdrawable: e <= era,
    });
  }
  chunks.sort((x, y) => x.era - y.era);
  // Staking's slashing span count (SlashingSpans: last non-zero slash + prior spans + the current one); none -> 0.
  const ss = json(stashSpans) as { prior?: unknown[] } | null;
  return {
    block: ctx.block,
    who: addr,
    wallet,
    member: {
      poolId,
      points: points.toString(),
      bonded: bonded.toString(),
      claimable: claimable.toString(),
      chunks,
      slashingSpans: ss ? 1 + (Array.isArray(ss.prior) ? ss.prior.length : 0) : 0,
    },
  };
}

// ---------------------------------------------------------------- calls

type TxFn = (...a: unknown[]) => { toHex(): string };
function tx(facts: RuntimeFacts, name: string): TxFn {
  const f = (
    reviewedRuntime(facts).decorated().tx as unknown as Record<
      string,
      Record<string, TxFn> | undefined
    >
  ).nominationPools?.[name];
  need(f, "This runtime has no NominationPools." + name + " call.");
  return f;
}
const uint = (v: string | bigint, what: string) => {
  const n = typeof v === "bigint" ? v : /^(0|[1-9]\d*)$/.test(v) ? BigInt(v) : -1n;
  need(n > 0n && n < 2n ** 128n, what + " must be a positive whole number of base units.");
  return n;
};
const idHex = (who: string) => u8aToHex(accountBytes(who)).toLowerCase();
const accountArg = (v: unknown) => {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const raw = o.id ?? o.Id;
  return typeof raw === "string" ? u8aToHex(decodeAddress(raw)).toLowerCase() : "";
};
function checked(
  facts: RuntimeFacts,
  hex: string,
  method: string,
  check: (args: Record<string, unknown>) => boolean,
): Hex {
  const d = decodeNativeCall(facts, hex);
  need(
    d.pallet === "NominationPools" && d.method === method && check(d.args),
    "The " + method + " call did not round-trip.",
  );
  return hex as Hex;
}

/** NominationPools.join(amount, pool_id): the account must not already be a pool member. */
export function earnJoinCall(facts: RuntimeFacts, poolId: number, amount: string | bigint): Hex {
  need(Number.isSafeInteger(poolId) && poolId > 0 && poolId < 2 ** 32, "Invalid pool id.");
  const a = uint(amount, "The amount");
  return checked(
    facts,
    tx(facts, "join")(a, poolId).toHex(),
    "join",
    (g) => String(g.amount) === a.toString() && String(g.pool_id) === String(poolId),
  );
}
/** NominationPools.bond_extra: add free balance, or compound the member's pending rewards. */
export function earnBondExtraCall(
  facts: RuntimeFacts,
  extra: { kind: "free"; amount: string | bigint } | { kind: "rewards" },
): Hex {
  if (extra.kind === "rewards")
    return checked(facts, tx(facts, "bondExtra")({ Rewards: null }).toHex(), "bond_extra", (g) =>
      JSON.stringify(g.extra).toLowerCase().includes("rewards"),
    );
  const a = uint(extra.amount, "The amount");
  return checked(
    facts,
    tx(facts, "bondExtra")({ FreeBalance: a }).toHex(),
    "bond_extra",
    (g) =>
      JSON.stringify(g.extra).toLowerCase().includes("freebalance") &&
      JSON.stringify(g.extra).includes(a.toString()),
  );
}
/** NominationPools.claim_payout: pay out the signer's pending rewards to the signer. */
export function earnClaimPayoutCall(facts: RuntimeFacts): Hex {
  return checked(facts, tx(facts, "claimPayout")().toHex(), "claim_payout", () => true);
}
/** NominationPools.unbond(member, points): starts the unbonding period; the points stop earning at once. */
export function earnUnbondCall(facts: RuntimeFacts, member: string, points: string | bigint): Hex {
  const p = uint(points, "The points");
  return checked(
    facts,
    tx(facts, "unbond")({ Id: idHex(member) }, p).toHex(),
    "unbond",
    (g) =>
      String(g.unbonding_points) === p.toString() && accountArg(g.member_account) === idHex(member),
  );
}
/** NominationPools.withdraw_unbonded(member, num_slashing_spans): moves unlocked chunks back to the member's free balance. */
export function earnWithdrawUnbondedCall(
  facts: RuntimeFacts,
  member: string,
  numSlashingSpans: number,
): Hex {
  need(
    Number.isSafeInteger(numSlashingSpans) && numSlashingSpans >= 0 && numSlashingSpans < 2 ** 32,
    "Invalid slashing span count.",
  );
  return checked(
    facts,
    tx(facts, "withdrawUnbonded")({ Id: idHex(member) }, numSlashingSpans).toHex(),
    "withdraw_unbonded",
    (g) =>
      String(g.num_slashing_spans) === String(numSlashingSpans) &&
      accountArg(g.member_account) === idHex(member),
  );
}

// ---------------------------------------------------------------- pre-sign check

export type EarnAction =
  | { kind: "join"; poolId: number; amount: bigint }
  | { kind: "bond_extra"; amount: bigint }
  | { kind: "compound" }
  | { kind: "claim_payout" }
  | { kind: "unbond"; points: bigint }
  | { kind: "withdraw_unbonded" };
export interface EarnCheckInput {
  action: EarnAction;
  overview: Pick<
    EarnOverview,
    | "minJoinBond"
    | "existentialDeposit"
    | "pools"
    | "maxUnbondingChunks"
    | "bondingEras"
    | "bondingDays"
  >;
  position: Pick<EarnPosition, "wallet" | "member">;
  /** Estimated network fee (planck). */
  fee: bigint;
  feeLimit?: bigint;
}
export interface EarnCheck {
  /** False when at least one blocker exists: the app must not ask the wallet to sign. */
  ok: boolean;
  blockers: string[];
  warnings: string[];
  /** Planck leaving the free balance (amount to bond plus fee); fee only for non-bonding actions. */
  spend: bigint;
  /** Free balance left after this call, or null when the balance could not be read. */
  freeAfter: bigint | null;
}

/** Decides, from real chain figures only, whether an Earn call can succeed and what the user must know first. */
export function checkEarnAction(i: EarnCheckInput): EarnCheck {
  const blockers: string[] = [];
  const warnings: string[] = [];
  const a = i.action;
  const m = i.position.member;
  const w = i.position.wallet;
  const ed = BigInt(i.overview.existentialDeposit);
  const limit = i.feeLimit ?? EARN_FEE_LIMIT;
  if (i.fee <= 0n) blockers.push("No network fee estimate is available.");
  if (i.fee > limit) blockers.push("The network fee is above SEAM's limit for Earn calls.");
  const bonding = a.kind === "join" || a.kind === "bond_extra" ? a.amount : 0n;
  const spend = bonding + i.fee;
  const free = w ? BigInt(w.free) : null;
  const spendable = w ? BigInt(w.free) - BigInt(w.frozen) : null;
  const freeAfter = free === null ? null : free - spend;
  if (!w) blockers.push("The account has no balance on this network.");
  else if (spendable! < spend)
    blockers.push(
      "Not enough free balance: this needs " +
        spend +
        " base units including the fee, and " +
        spendable +
        " are spendable.",
    );
  else if (spendable! - spend < ed)
    blockers.push(
      "The account would fall below the existential deposit of " +
        ed +
        " base units. Keep at least that much free.",
    );
  const fully = !!m && BigInt(m.points) === 0n && m.chunks.length > 0;
  const pool =
    a.kind === "join"
      ? i.overview.pools.find((p) => p.id === a.poolId)
      : m
        ? i.overview.pools.find((p) => p.id === m.poolId)
        : undefined;
  if (a.kind === "join") {
    if (m)
      blockers.push(
        fully
          ? "This account is fully unbonding from pool " +
              m.poolId +
              ". Withdraw its unlocked funds once the unbonding period ends; only then can it join again."
          : "This account is already in pool " + m.poolId + ". Use Add to my stake instead.",
      );
    if (!pool) blockers.push("Pool " + a.poolId + " was not found on chain.");
    else {
      if (pool.state !== "Open")
        blockers.push(
          "Pool " +
            pool.id +
            " is " +
            pool.state.toLowerCase() +
            " and does not accept new members.",
        );
      if (pool.maxMembers !== null && pool.memberCount >= pool.maxMembers)
        blockers.push("Pool " + pool.id + " is full.");
    }
    if (a.amount < BigInt(i.overview.minJoinBond))
      blockers.push("The minimum to join is " + i.overview.minJoinBond + " base units.");
  } else if (!m) blockers.push("This account is not in a pool.");
  if (m && !pool) blockers.push("The member's pool was not found on chain.");
  // Verified live on V3 (dry run): a member with no points left cannot bond more, compound or claim (FullyUnbonding).
  if (fully && (a.kind === "bond_extra" || a.kind === "compound" || a.kind === "claim_payout"))
    blockers.push(
      "This account has unbonded everything from pool " +
        m!.poolId +
        " and can no longer bond, compound or claim there. Withdraw its unlocked funds after the unbonding period, then join again.",
    );
  if (a.kind === "bond_extra" || a.kind === "compound") {
    if (pool && pool.state !== "Open")
      blockers.push(
        "Pool " +
          pool.id +
          " is " +
          pool.state.toLowerCase() +
          " and does not accept more bonding.",
      );
  }
  if (a.kind === "compound" && m && BigInt(m.claimable) === 0n)
    blockers.push("There are no rewards to compound.");
  if (a.kind === "claim_payout" && m && BigInt(m.claimable) === 0n)
    blockers.push("There are no rewards to claim.");
  if (a.kind === "unbond" && m) {
    if (BigInt(m.points) === 0n) blockers.push("There is nothing bonded to unbond.");
    else if (a.points > BigInt(m.points))
      blockers.push("You only have " + m.points + " points bonded.");
    const max = i.overview.maxUnbondingChunks;
    if (max !== null && m.chunks.length >= max)
      warnings.push(
        "You already have " +
          m.chunks.length +
          " unbonding chunks (limit " +
          max +
          "). The chain rejects a new one if no chunk shares the new unlock era.",
      );
    warnings.push(
      "Unbonding takes " +
        i.overview.bondingEras +
        " eras" +
        (i.overview.bondingDays !== null
          ? " (about " + Math.round(i.overview.bondingDays) + " days)"
          : "") +
        ". The unbonded amount earns nothing and cannot be cancelled or moved while it waits.",
    );
  }
  if (a.kind === "withdraw_unbonded" && m && !m.chunks.some((c) => c.withdrawable))
    blockers.push("No unbonding chunk has unlocked yet.");
  if (a.kind === "join" || a.kind === "bond_extra" || a.kind === "compound") {
    if (pool?.commissionPpb != null && pool.commissionPpb >= EARN_HIGH_COMMISSION_PPB)
      warnings.push(
        "Pool " +
          pool.id +
          " keeps " +
          (pool.commissionPpb / 10_000_000).toFixed(pool.commissionPpb % 10_000_000 ? 2 : 0) +
          "% of rewards as commission.",
      );
    warnings.push(
      "Bonded funds are locked. To get them back you must unbond and wait " +
        i.overview.bondingEras +
        " eras" +
        (i.overview.bondingDays !== null
          ? " (about " + Math.round(i.overview.bondingDays) + " days)"
          : "") +
        ".",
    );
  }
  return { ok: blockers.length === 0, blockers, warnings, spend, freeAfter };
}
