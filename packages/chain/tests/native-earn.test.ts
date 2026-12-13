/** Offline: Earn reads, call builders, pre-sign checks and the sign/submit path against a mocked V3 chain (real spec-3002 metadata). */
import { beforeAll, describe, expect, it } from "vitest";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady } from "@polkadot/util-crypto";
import {
  checkEarnAction,
  decodeNativeCall,
  earnBondExtraCall,
  earnClaimPayoutCall,
  earnJoinCall,
  earnUnbondCall,
  earnWithdrawUnbondedCall,
  poolAccount,
  prepareNativeCall,
  readEarnOverview,
  readEarnPosition,
  submitPreparedNativeCall,
  type EarnCheckInput,
} from "../src/index.js";

const mockUrl = new URL("../../../tests/e2e-app/earn-chain.mjs", import.meta.url).href;
type Chain = Awaited<
  ReturnType<(typeof import("../../../tests/e2e-app/earn-chain.mjs"))["createEarnChain"]>
>;
let create: (o?: Record<string, unknown>) => Promise<Chain>;
let T: bigint;
let me: string;
let key: ReturnType<Keyring["addFromUri"]>;
beforeAll(async () => {
  await cryptoWaitReady();
  key = new Keyring({ type: "sr25519", ss58Format: 42 }).addFromUri("//EarnUnit");
  me = key.address;
  const m = (await import(/* @vite-ignore */ mockUrl)) as {
    createEarnChain: typeof create;
    T: bigint;
  };
  create = m.createEarnChain;
  T = m.T;
});
const ctxOf = async (c: Chain) => {
  const { readNativeSwapContext } = await import("../src/index.js");
  return readNativeSwapContext(c.send);
};
async function sign(c: Chain, callHex: string) {
  const ctx = await ctxOf(c);
  const p = await prepareNativeCall(c.send, me, callHex as `0x${string}`, ctx);
  const payload = c.registry.createType("ExtrinsicPayload", p.request.payload, { version: 4 });
  return submitPreparedNativeCall(c.send, p, payload.sign(key).signature as string);
}

describe("readEarnOverview", () => {
  it("reads every pool with state, members, points, bonded balance and commission", async () => {
    const c = await create({ me });
    const o = await readEarnOverview(c.send, await ctxOf(c));
    expect(o.pools.map((p) => [p.id, p.state, p.memberCount])).toEqual([
      [1, "Open", 8],
      [2, "Open", 3],
      [3, "Blocked", 1],
    ]);
    expect(o.pools[0]).toMatchObject({
      points: (200_000n * T).toString(),
      bonded: (200_000n * T).toString(),
      commissionPpb: 1_000_000_000,
      name: "Seam test pool",
      maxMembers: 32,
    });
    expect(o.pools[1]!.commissionPpb).toBe(50_000_000);
    expect(o.pools[2]).toMatchObject({ commissionPpb: null, name: null });
    expect(o).toMatchObject({
      minJoinBond: T.toString(),
      bondingEras: 672,
      activeEra: 245,
      currentEra: 245,
      complete: true,
      existentialDeposit: (10n ** 13n).toString(),
    });
    // 672 eras x 6 sessions x 600 blocks x 6 s = 168 days, from the runtime's own constants
    expect(o.bondingDays).toBeCloseTo(168, 5);
  });
  it("derives the same pool account the runtime reports for pool 1", async () => {
    const c = await create({ me });
    expect(poolAccount(c.facts, 1, "bonded")).toBe(
      "5EYCAe5ijiYfAXEth5DCfmQ9jnv4BFmdonKpbxwrc2nAw5uj",
    );
    expect(poolAccount(c.facts, 1, "reward")).toBe(
      "5EYCAe5ijiYfAXEth5DUQnwjrHbFdosWYTGL9udh4reuCmSC",
    );
    expect(() => poolAccount(c.facts, 0, "bonded")).toThrow();
  });
  it("fails closed on an unreviewed runtime and on unreadable state", async () => {
    const c = await create({ me });
    const ctx = await ctxOf(c);
    const bad = {
      ...ctx,
      facts: { ...ctx.facts, fingerprint: { ...ctx.facts.fingerprint, specVersion: 9999 } },
    };
    await expect(readEarnOverview(c.send, bad)).rejects.toThrow(/reviewed/);
    await expect(readEarnPosition(c.send, bad, me)).rejects.toThrow(/reviewed/);
    const broken = async (m: string, p: unknown[]) => {
      if (m === "state_call") throw new Error("node dropped the request");
      return c.send(m, p);
    };
    await expect(readEarnOverview(broken, ctx)).rejects.toThrow(/dropped/);
  });
});

describe("calls, positions and the wallet-signed path", () => {
  it("builds all five calls and decodes each back", async () => {
    const c = await create({ me });
    const f = c.facts;
    expect(decodeNativeCall(f, earnJoinCall(f, 1, "100000000000000"))).toMatchObject({
      pallet: "NominationPools",
      method: "join",
      args: { amount: "100000000000000", pool_id: "1" },
    });
    expect(decodeNativeCall(f, earnBondExtraCall(f, { kind: "free", amount: 5n })).method).toBe(
      "bond_extra",
    );
    expect(decodeNativeCall(f, earnBondExtraCall(f, { kind: "rewards" })).method).toBe(
      "bond_extra",
    );
    expect(decodeNativeCall(f, earnClaimPayoutCall(f)).method).toBe("claim_payout");
    expect(decodeNativeCall(f, earnUnbondCall(f, me, 7n)).args.unbonding_points).toBe("7");
    expect(decodeNativeCall(f, earnWithdrawUnbondedCall(f, me, 2)).args.num_slashing_spans).toBe(
      "2",
    );
  });
  it("refuses malformed inputs", async () => {
    const c = await create({ me });
    const f = c.facts;
    expect(() => earnJoinCall(f, 0, 5n)).toThrow(/pool/);
    expect(() => earnJoinCall(f, 1, "0")).toThrow(/positive/);
    expect(() => earnJoinCall(f, 1, "1.5")).toThrow(/whole/);
    expect(() => earnUnbondCall(f, "0x" + "11".repeat(20), 1n)).toThrow();
    expect(() => earnWithdrawUnbondedCall(f, me, -1)).toThrow(/slashing/);
    expect(() => earnBondExtraCall(f, { kind: "free", amount: 2n ** 128n })).toThrow();
  });
  it("join -> position -> unbond -> chunk with era -> withdraw, each signed once through the wallet path", async () => {
    const c = await create({ me, free: 500n * T });
    expect((await readEarnPosition(c.send, await ctxOf(c), me)).member).toBeNull();
    const join = await sign(c, earnJoinCall(c.facts, 2, T));
    expect(join).toMatch(/^0x[0-9a-f]{64}$/);
    let pos = await readEarnPosition(c.send, await ctxOf(c), me);
    expect(pos.member).toMatchObject({
      poolId: 2,
      points: T.toString(),
      bonded: T.toString(),
      claimable: "0",
      chunks: [],
      slashingSpans: 0,
    });
    expect(BigInt(pos.wallet!.reserved)).toBe(T);
    await sign(c, earnUnbondCall(c.facts, me, T / 2n));
    pos = await readEarnPosition(c.send, await ctxOf(c), me);
    expect(pos.member!.points).toBe((T / 2n).toString());
    expect(pos.member!.chunks).toEqual([
      {
        era: 245 + 672,
        points: (T / 2n).toString(),
        balance: (T / 2n).toString(),
        withdrawable: false,
      },
    ]);
    expect(c.state.submitted).toHaveLength(2);
    // time passes: the chunk unlocks and can be withdrawn
    c.state.currentEra = 917;
    pos = await readEarnPosition(c.send, await ctxOf(c), me);
    expect(pos.member!.chunks[0]!.withdrawable).toBe(true);
    await sign(c, earnWithdrawUnbondedCall(c.facts, me, pos.member!.slashingSpans));
    pos = await readEarnPosition(c.send, await ctxOf(c), me);
    expect(pos.member!.chunks).toEqual([]);
  });
  it("reads claimable rewards and compounds them", async () => {
    const c = await create({ me, rewards: { [me]: 3n * T } });
    await sign(c, earnJoinCall(c.facts, 1, T));
    c.state.rewards[me] = 3n * T;
    let pos = await readEarnPosition(c.send, await ctxOf(c), me);
    expect(pos.member!.claimable).toBe((3n * T).toString());
    await sign(c, earnBondExtraCall(c.facts, { kind: "rewards" }));
    pos = await readEarnPosition(c.send, await ctxOf(c), me);
    expect(pos.member).toMatchObject({ claimable: "0", points: (4n * T).toString() });
  });
  it("a failed signed dry run never reaches submit; a bad signature is refused", async () => {
    const c = await create({ me });
    c.state.dryRunFail = true;
    await expect(sign(c, earnJoinCall(c.facts, 1, T))).rejects.toThrow(/dry run/);
    expect(c.log).not.toContain("author_submitExtrinsic");
    c.state.dryRunFail = false;
    const p = await prepareNativeCall(c.send, me, earnJoinCall(c.facts, 1, T), await ctxOf(c));
    await expect(submitPreparedNativeCall(c.send, p, "0x00" + "ab".repeat(64))).rejects.toThrow(
      /signed bytes|signature/i,
    );
    expect(c.log).not.toContain("author_submitExtrinsic");
  });
});

describe("checkEarnAction", () => {
  const overview = {
    minJoinBond: "100000000000000",
    existentialDeposit: "10000000000000",
    maxUnbondingChunks: 8,
    bondingEras: 672,
    bondingDays: 168,
    pools: [
      {
        id: 1,
        state: "Open" as const,
        name: null,
        memberCount: 3,
        maxMembers: 32,
        points: "1",
        bonded: "1",
        commissionPpb: 1_000_000_000,
        commissionMaxPpb: null,
        bondedAccount: "x",
      },
      {
        id: 2,
        state: "Blocked" as const,
        name: null,
        memberCount: 3,
        maxMembers: 3,
        points: "1",
        bonded: "1",
        commissionPpb: 0,
        commissionMaxPpb: null,
        bondedAccount: "x",
      },
    ],
  };
  const wallet = { free: (500n * 10n ** 14n).toString(), reserved: "0", frozen: "0" };
  const member = {
    poolId: 1,
    points: "500",
    bonded: "500",
    claimable: "0",
    chunks: [] as { era: number; points: string; balance: string; withdrawable: boolean }[],
    slashingSpans: 0,
  };
  const base = (over: Partial<EarnCheckInput>): EarnCheckInput => ({
    action: { kind: "join", poolId: 1, amount: 10n ** 14n },
    overview,
    position: { wallet, member: null },
    fee: 18_000_000_000n,
    ...over,
  });
  it("allows a join and warns about the lock-up and a 100% commission", () => {
    const r = checkEarnAction(base({}));
    expect(r.ok).toBe(true);
    expect(r.spend).toBe(10n ** 14n + 18_000_000_000n);
    expect(r.warnings.join(" ")).toMatch(/672 eras \(about 168 days\)/);
    expect(r.warnings.join(" ")).toMatch(/100% of rewards as commission/);
  });
  it("blocks below the minimum, a blocked or full pool, an existing member and a missing pool", () => {
    expect(
      checkEarnAction(
        base({ action: { kind: "join", poolId: 1, amount: 10n ** 14n - 1n } }),
      ).blockers.join(),
    ).toMatch(/minimum/);
    expect(
      checkEarnAction(
        base({ action: { kind: "join", poolId: 2, amount: 10n ** 14n } }),
      ).blockers.join(),
    ).toMatch(/blocked/);
    expect(checkEarnAction(base({ position: { wallet, member } })).blockers.join()).toMatch(
      /already in pool 1/,
    );
    expect(
      checkEarnAction(
        base({ action: { kind: "join", poolId: 9, amount: 10n ** 14n } }),
      ).blockers.join(),
    ).toMatch(/not found/);
  });
  it("blocks when the balance, fee or existential deposit would not hold", () => {
    const poor = {
      free: (10n ** 14n + 18_000_000_000n + 10n ** 13n - 1n).toString(),
      reserved: "0",
      frozen: "0",
    };
    expect(
      checkEarnAction(base({ position: { wallet: poor, member: null } })).blockers.join(),
    ).toMatch(/existential deposit/);
    expect(
      checkEarnAction(
        base({ position: { wallet: { free: "5", reserved: "0", frozen: "0" }, member: null } }),
      ).blockers.join(),
    ).toMatch(/Not enough/);
    expect(
      checkEarnAction(
        base({ position: { wallet: { ...wallet, frozen: wallet.free }, member: null } }),
      ).ok,
    ).toBe(false);
    expect(checkEarnAction(base({ position: { wallet: null, member: null } })).ok).toBe(false);
    expect(checkEarnAction(base({ fee: 10n ** 14n + 1n })).blockers.join()).toMatch(/fee is above/);
    expect(checkEarnAction(base({ fee: 0n })).ok).toBe(false);
  });
  it("treats a member with no points left as fully unbonding (verified live: bond_extra fails with FullyUnbonding)", () => {
    const gone = {
      ...member,
      points: "0",
      bonded: "0",
      claimable: "5",
      chunks: [{ era: 917, points: "9", balance: "9", withdrawable: false }],
    };
    const pos = { wallet, member: gone };
    for (const action of [
      { kind: "bond_extra", amount: 5n },
      { kind: "compound" },
      { kind: "claim_payout" },
    ] as const)
      expect(checkEarnAction(base({ action, position: pos })).blockers.join(), action.kind).toMatch(
        /unbonded everything/,
      );
    expect(checkEarnAction(base({ position: pos })).blockers.join()).toMatch(
      /fully unbonding from pool 1/,
    );
    expect(
      checkEarnAction(
        base({ action: { kind: "withdraw_unbonded" }, position: pos }),
      ).blockers.join(),
    ).toMatch(/No unbonding chunk has unlocked/);
    const unlocked = {
      ...gone,
      chunks: [{ era: 1, points: "9", balance: "9", withdrawable: true }],
    };
    expect(
      checkEarnAction(
        base({ action: { kind: "withdraw_unbonded" }, position: { wallet, member: unlocked } }),
      ).ok,
    ).toBe(true);
  });
  it("covers add, claim, unbond and withdraw", () => {
    const pos = { wallet, member };
    expect(
      checkEarnAction(
        base({ action: { kind: "bond_extra", amount: 5n }, position: { wallet, member: null } }),
      ).blockers.join(),
    ).toMatch(/not in a pool/);
    expect(
      checkEarnAction(base({ action: { kind: "claim_payout" }, position: pos })).blockers.join(),
    ).toMatch(/no rewards/);
    expect(
      checkEarnAction(
        base({
          action: { kind: "compound" },
          position: { wallet, member: { ...member, claimable: "9" } },
        }),
      ).ok,
    ).toBe(true);
    const un = checkEarnAction(base({ action: { kind: "unbond", points: 500n }, position: pos }));
    expect(un.ok).toBe(true);
    expect(un.warnings.join(" ")).toMatch(/672 eras .* cannot be cancelled/);
    expect(
      checkEarnAction(
        base({ action: { kind: "unbond", points: 501n }, position: pos }),
      ).blockers.join(),
    ).toMatch(/only have 500/);
    expect(
      checkEarnAction(
        base({ action: { kind: "withdraw_unbonded" }, position: pos }),
      ).blockers.join(),
    ).toMatch(/No unbonding chunk/);
    const ready = {
      ...member,
      chunks: [{ era: 1, points: "1", balance: "1", withdrawable: true }],
    };
    expect(
      checkEarnAction(
        base({ action: { kind: "withdraw_unbonded" }, position: { wallet, member: ready } }),
      ).ok,
    ).toBe(true);
  });
});
