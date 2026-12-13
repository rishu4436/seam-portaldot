// A mocked Portaldot V3 chain for the Earn flow: real spec-3002 metadata and SCALE storage, nomination-pool state that
// the signed calls actually change. Shared by the Earn unit tests and the browser E2E. No network, no funds.
// Usage: const chain = await createEarnChain({ me: "5...", free: 500n * 10n ** 14n }); chain.send(method, params).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { hexToU8a, u8aToHex } from "@polkadot/util";
import { blake2AsHex, decodeAddress, encodeAddress } from "@polkadot/util-crypto";
import {
  chainInputsFromSnapshot,
  decodeNativeCall,
  decodeRuntime,
  factsFromChainInputs,
  storageKey,
} from "@seam/chain";

const ev = (n) => fileURLToPath(new URL(`../../evidence/v3-discovery/${n}`, import.meta.url));
export const T = 10n ** 14n; // 1 tPOT
const hex = (u8) => u8aToHex(u8);

export async function createEarnChain(o = {}) {
  const inputs = chainInputsFromSnapshot(
    JSON.parse(readFileSync(ev("portaldot-v3-spec3002-snapshot.json"), "utf8")),
    readFileSync(ev("portaldot-v3-spec3002-metadata.hex"), "utf8").trim(),
  );
  const facts = factsFromChainInputs(inputs);
  const rt = decodeRuntime(facts);
  const q = rt.decorated().query;
  const head = { number: 900_000, hash: blake2AsHex("earn-mock-head", 256) };
  const S = {
    activeEra: o.activeEra ?? 245,
    currentEra: o.currentEra ?? 245,
    bonding: 672,
    fee: o.fee ?? 18_107_371_803n,
    minJoin: o.minJoin ?? 1n * T,
    ed: 10n ** 13n,
    pools: o.pools ?? [
      {
        id: 1,
        state: "Open",
        points: 200_000n * T,
        members: 8,
        commission: 1_000_000_000,
        name: "Seam test pool",
      },
      {
        id: 2,
        state: "Open",
        points: 5_000n * T,
        members: 3,
        commission: 50_000_000,
        name: "Low commission",
      },
      { id: 3, state: "Blocked", points: 40n * T, members: 1, commission: null, name: "" },
    ],
    members: o.members ?? {},
    balances: {
      ...(o.me ? { [o.me]: { free: o.free ?? 500n * T, reserved: 0n, frozen: 0n } } : {}),
      ...(o.balances ?? {}),
    },
    rewards: o.rewards ?? {},
    nonce: 0,
    submitted: [],
    dryRunFail: false,
  };
  const reg = rt.registry;
  const enc = (entry, value) => {
    const t = entry.meta.type.isMap ? entry.meta.type.asMap.value : entry.meta.type.asPlain;
    return hex(reg.createTypeUnsafe(reg.createLookupType(t), [value]).toU8a());
  };
  const bondedKeys = () => S.pools.map((p) => storageKey(q.nominationPools.bondedPools, p.id));
  const dump = () => {
    const m = new Map();
    const put = (entry, args, value) =>
      m.set(storageKey(entry, ...args).toLowerCase(), enc(entry, value));
    const acct = (n) => hex(decodeAddress(n));
    put(q.nominationPools.minJoinBond, [], S.minJoin);
    put(q.nominationPools.maxPoolMembersPerPool, [], 32);
    put(q.staking.activeEra, [], { index: S.activeEra, start: 1_797_144_846_000 });
    put(q.staking.currentEra, [], S.currentEra);
    for (const p of S.pools) {
      put(q.nominationPools.bondedPools, [p.id], {
        commission: {
          current:
            p.commission == null
              ? null
              : [p.commission, acct("5GfFjaXp9bEeT17Qe4Xn77n6uZxeGXKR72GVrj1hGwk6whWg")],
          max: null,
          changeRate: null,
          throttleFrom: null,
          claimPermission: { Permissionless: null },
        },
        memberCounter: p.members,
        points: p.points,
        roles: {
          depositor: acct("5GfFjaXp9bEeT17Qe4Xn77n6uZxeGXKR72GVrj1hGwk6whWg"),
          root: null,
          nominator: null,
          bouncer: null,
        },
        state: p.state,
      });
      if (p.name) put(q.nominationPools.metadata, [p.id], p.name);
      const withEra = {};
      for (const mem of Object.values(S.members))
        if (mem.poolId === p.id)
          for (const [era, pts] of Object.entries(mem.unbonding)) {
            withEra[era] = {
              points: (BigInt(withEra[era]?.points ?? 0) + pts).toString(),
              balance: (BigInt(withEra[era]?.balance ?? 0) + pts).toString(),
            };
          }
      if (Object.keys(withEra).length)
        put(q.nominationPools.subPoolsStorage, [p.id], {
          noEra: { points: 0, balance: 0 },
          withEra,
        });
    }
    for (const [who, mem] of Object.entries(S.members))
      put(q.nominationPools.poolMembers, [who], {
        poolId: mem.poolId,
        points: mem.points,
        lastRecordedRewardCounter: 0,
        unbondingEras: Object.fromEntries(Object.entries(mem.unbonding).map(([e, p]) => [e, p])),
      });
    for (const [who, b] of Object.entries(S.balances))
      put(q.system.account, [who], {
        nonce: 0,
        consumers: 0,
        providers: 1,
        sufficients: 0,
        data: {
          free: b.free,
          reserved: b.reserved,
          frozen: b.frozen,
          flags: "0x80000000000000000000000000000000",
        },
      });
    return m;
  };
  const pool = (id) => S.pools.find((p) => p.id === id);
  const apply = (call) => {
    const d = decodeNativeCall(facts, call);
    if (d.pallet !== "NominationPools")
      throw new Error("mock: unsupported call " + d.pallet + "." + d.method);
    return d;
  };
  const effect = (signer, d) => {
    const bal = S.balances[signer];
    if (!bal) throw new Error("mock: signer has no balance");
    bal.free -= S.fee;
    const mem = S.members[signer];
    const a = d.args;
    if (d.method === "join") {
      const amount = BigInt(a.amount);
      if (mem) throw new Error("mock: AccountBelongsToOtherPool");
      bal.free -= amount;
      bal.reserved += amount;
      S.members[signer] = { poolId: Number(a.pool_id), points: amount, unbonding: {} };
      pool(Number(a.pool_id)).points += amount;
      pool(Number(a.pool_id)).members += 1;
    } else if (d.method === "bond_extra") {
      const x = a.extra;
      const rewards = JSON.stringify(x).toLowerCase().includes("rewards");
      const amount = rewards ? (S.rewards[signer] ?? 0n) : BigInt(Object.values(x)[0]);
      if (!rewards) {
        bal.free -= amount;
        bal.reserved += amount;
      }
      S.rewards[signer] = rewards ? 0n : (S.rewards[signer] ?? 0n);
      mem.points += amount;
      pool(mem.poolId).points += amount;
    } else if (d.method === "claim_payout") {
      bal.free += S.rewards[signer] ?? 0n;
      S.rewards[signer] = 0n;
    } else if (d.method === "unbond") {
      const p = BigInt(a.unbonding_points);
      mem.points -= p;
      pool(mem.poolId).points -= p;
      const era = S.activeEra + S.bonding;
      mem.unbonding[era] = (mem.unbonding[era] ?? 0n) + p;
    } else if (d.method === "withdraw_unbonded") {
      for (const [era, p] of Object.entries(mem.unbonding))
        if (Number(era) <= S.currentEra) {
          bal.free += p;
          bal.reserved -= p;
          delete mem.unbonding[era];
        }
      if (mem.points === 0n && !Object.keys(mem.unbonding).length) {
        delete S.members[signer];
        pool(mem.poolId).members -= 1;
      }
    } else throw new Error("mock: unsupported method " + d.method);
  };
  const log = [];
  const send = async (method, params = []) => {
    log.push(method);
    switch (method) {
      case "chain_getBlockHash":
        return params[0] === 0 ? inputs.genesisHash : head.hash;
      case "chain_getFinalizedHead":
        return head.hash;
      case "chain_getHeader":
        return { number: "0x" + head.number.toString(16), parentHash: "0x" + "00".repeat(32) };
      case "state_getMetadata":
        return inputs.metadataHex;
      case "state_getRuntimeVersion":
        return inputs.runtimeVersion;
      case "system_properties":
        return inputs.properties;
      case "system_accountNextIndex":
        return S.nonce;
      case "payment_queryInfo":
        return {
          weight: { refTime: 1, proofSize: 1 },
          class: "normal",
          partialFee: S.fee.toString(),
        };
      case "state_getKeysPaged": {
        const [prefix, count] = params;
        return bondedKeys()
          .filter((k) => k.startsWith(prefix))
          .slice(0, count);
      }
      case "state_getStorage":
        return dump().get(String(params[0]).toLowerCase()) ?? null;
      case "state_call": {
        const [name, input] = params;
        const b = hexToU8a(input);
        const u128 = (n) => hex(reg.createType("u128", n).toU8a());
        if (name === "NominationPoolsApi_points_to_balance")
          return u128(BigInt(reg.createType("u128", b.slice(4)).toString()));
        if (name === "NominationPoolsApi_pending_rewards")
          return u128(S.rewards[encodeAddress(b, 42)] ?? 0n);
        throw new Error("mock: unsupported runtime api " + name);
      }
      case "system_dryRun":
        return S.dryRunFail ? "0x010004" : "0x0000";
      case "author_submitExtrinsic": {
        const ext = reg.createType("Extrinsic", params[0]);
        const signer = ext.signer.toString();
        if (ext.nonce.toNumber() !== S.nonce)
          throw new Error("1010: Invalid Transaction: bad nonce");
        effect(signer, apply(ext.method.toHex()));
        S.nonce += 1;
        head.number += 1;
        head.hash = blake2AsHex("earn-mock-" + head.number, 256);
        S.submitted.push(params[0]);
        return blake2AsHex(params[0], 256);
      }
      default:
        throw new Error("mock: unsupported RPC " + method);
    }
  };
  return { send, state: S, facts, inputs, registry: reg, log };
}
