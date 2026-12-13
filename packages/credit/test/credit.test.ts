// SEAM P2P credit on a local Anvil chain. Every behavioural test runs twice: against the deployed Yul build
// (contracts/credit/SeamP2PCredit.yul) and against the readable Solidity reference, so the two must agree.
// Assets-pallet precompiles are stood in for by MockAsset code placed at precompile-shaped addresses.
// Local-chain results only; Portaldot V3 evidence is in evidence/testnet-v3/seam2/credit-*.json.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  getAddress,
  http,
  parseUnits,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { foundry } from "viem/chains";
// @ts-expect-error untyped build script
import { buildCreditContracts } from "../scripts/build-contracts.mjs";
import {
  CREDIT_BUILD,
  CreditReader,
  assetAbi,
  assetPrecompileAddress,
  creditCalldata,
  creditFailCode,
  decodeCreditCall,
  decodeCreditEvent,
  interestForApr,
  compareCreditRefinancing,
  type LoanTerms,
} from "../src/index.js";
import { startAnvil } from "./anvil.js";

type Built = { abi: Abi; bytecode: Hex; runtime: Hex };
let node: { url: string; stop: () => void };
let pub: ReturnType<typeof createPublicClient>;
let accounts: Address[];
let all: Record<string, Built>;
const USD = assetPrecompileAddress(1001);
const ETH = assetPrecompileAddress(1002);
const [DEPLOYER, BORROWER, LENDER, OTHER] = [0, 1, 2, 3];

const wallet = (i: number) =>
  createWalletClient({ chain: foundry, account: accounts[i]!, transport: http(node.url) });
async function send(from: number, to: Address, data: Hex, gas?: bigint) {
  const hash = await wallet(from).sendTransaction({ to, data, ...(gas ? { gas } : {}) });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error("tx reverted");
  return r;
}
/** Asserts the call reverts with Fail(code) name, or (for non-credit reverts) a message substring. */
async function mustRevert(from: number, to: Address, data: Hex, reason: string) {
  let msg = "";
  try {
    await pub.call({ account: accounts[from]!, to, data });
  } catch (e) {
    const err = e as { message: string; walk?: (f: (x: unknown) => boolean) => unknown };
    const inner = err.walk?.((x) => typeof (x as { data?: unknown }).data === "string") as
      { data?: string } | undefined;
    msg = `${inner?.data ?? ""} ${err.message}`;
  }
  expect(creditFailCode(msg) ?? msg).toContain(reason);
}
async function place(name: string, at: Address) {
  await pub.request({
    method: "anvil_setCode" as never,
    params: [at, all[name]!.runtime] as never,
  });
}
const tok = (fn: string, args: unknown[]) =>
  encodeFunctionData({ abi: all.MockAsset!.abi, functionName: fn, args });
const bal = async (token: Address, who: Address) =>
  (await pub.readContract({
    address: token,
    abi: assetAbi,
    functionName: "balanceOf",
    args: [who],
  })) as bigint;
const now = async () => (await pub.getBlock()).timestamp;
const warp = async (s: number) => {
  await pub.request({ method: "evm_increaseTime" as never, params: [s] as never });
  await pub.request({ method: "evm_mine" as never, params: [] as never });
};

beforeAll(async () => {
  node = await startAnvil();
  pub = createPublicClient({ chain: foundry, transport: http(node.url) });
  accounts = (await pub.request({ method: "eth_accounts" as never })) as Address[];
  all = buildCreditContracts({ includeTest: true }).contracts;
}, 60_000);
afterAll(() => node?.stop());

describe("build", () => {
  it("committed artifacts match a fresh pinned-solc build; deployed code is the Yul build", () => {
    const fresh = buildCreditContracts();
    expect(fresh.contracts.SeamP2PCredit.bytecode).toBe(CREDIT_BUILD.SeamP2PCredit.bytecode);
    expect(fresh.contracts.SeamP2PCredit.runtime).toBe(CREDIT_BUILD.SeamP2PCredit.runtime);
    expect(fresh.yulSourceHash).toBe(CREDIT_BUILD.yulSourceHash);
    expect(fresh.referenceSourceHash).toBe(CREDIT_BUILD.referenceSourceHash);
    // V3 charged ~0.078 tPOT deposit per code byte on spec 3002 (~0.0156 since spec 3003); keep the deployed runtime small
    expect((CREDIT_BUILD.SeamP2PCredit.runtime.length - 2) / 2).toBeLessThan(1700);
  });
});

for (const impl of ["SeamP2PCredit", "SeamP2PCreditReference"] as const) {
  describe(`${impl}`, () => {
    let credit: Address;
    let snap: Hex;
    const reader = () => new CreditReader(pub, credit);
    async function terms(over: Partial<LoanTerms> = {}): Promise<LoanTerms> {
      const principal = parseUnits("1000", 6);
      return {
        principalToken: USD,
        collateralToken: ETH,
        principal,
        interest: interestForApr(principal, 1200n, 30n * 86400n),
        collateral: parseUnits("1", 18),
        duration: 30n * 86400n,
        gracePeriod: 86400n,
        openUntil: (await now()) + 3600n,
        ...over,
      };
    }
    const approve = (from: number, token: Address, amount: bigint) =>
      send(from, token, creditCalldata.approve(credit, amount));
    async function openRequest(t: LoanTerms, from = BORROWER): Promise<bigint> {
      await approve(from, t.collateralToken, t.collateral);
      await send(from, credit, creditCalldata.openRequest(t, await now()));
      return reader().loanCount();
    }
    async function activeLoan(over: Partial<LoanTerms> = {}) {
      const t = await terms(over);
      const id = await openRequest(t);
      await approve(LENDER, USD, t.principal);
      await send(LENDER, credit, creditCalldata.take(id));
      return { t, id };
    }

    beforeAll(async () => {
      const hash = await wallet(DEPLOYER).deployContract({
        abi: all[impl]!.abi,
        bytecode: all[impl]!.bytecode,
      });
      credit = (await pub.waitForTransactionReceipt({ hash })).contractAddress!;
      await place("MockAsset", USD);
      await place("MockAsset", ETH);
      for (const i of [BORROWER, LENDER, OTHER]) {
        await send(i, USD, tok("mint", [accounts[i], parseUnits("10000", 6)]));
        await send(i, ETH, tok("mint", [accounts[i], parseUnits("10", 18)]));
      }
      snap = (await pub.request({ method: "evm_snapshot" as never })) as Hex;
    }, 60_000);
    beforeEach(async () => {
      await pub.request({ method: "evm_revert" as never, params: [snap] as never });
      snap = (await pub.request({ method: "evm_snapshot" as never })) as Hex;
    });

    it("request -> take -> partial repay -> capped full repay releases collateral; balances reconcile exactly", async () => {
      const t = await terms();
      const B = accounts[BORROWER]!,
        L = accounts[LENDER]!;
      const b0 = { usd: await bal(USD, B), eth: await bal(ETH, B) };
      const l0 = { usd: await bal(USD, L), eth: await bal(ETH, L) };
      const id = await openRequest(t);
      expect(id).toBe(1n);
      let v = await reader().loan(id, await now());
      expect(v).toMatchObject({
        kind: "request",
        state: "open",
        phase: "open",
        borrower: getAddress(B),
        lender: null,
      });
      expect(await bal(ETH, credit)).toBe(t.collateral);

      await approve(LENDER, USD, t.principal);
      const r = await send(LENDER, credit, creditCalldata.take(id));
      const ev = r.logs.map((l) => decodeCreditEvent(l.topics as Hex[], l.data)).filter(Boolean);
      expect(ev).toHaveLength(1);
      expect(ev[0]).toMatchObject({ id, actor: getAddress(L), action: "activated", total: 0n });
      v = await reader().loan(id, await now());
      expect(v).toMatchObject({
        state: "active",
        phase: "current",
        lender: getAddress(L),
        aprBps: 1200n,
      });
      expect(ev[0]!.value).toBe(v.maturity);

      const half = v.totalDue / 2n;
      await approve(BORROWER, USD, v.totalDue);
      const rp = await send(BORROWER, credit, creditCalldata.repay(id, half));
      const credEv = rp.logs.filter((l) => getAddress(l.address) === getAddress(credit));
      expect(credEv.map((l) => decodeCreditEvent(l.topics as Hex[], l.data))).toEqual([
        { id, actor: getAddress(B), action: "repayment", value: half, total: half },
      ]);
      v = await reader().loan(id, await now());
      expect(v.outstanding).toBe(v.totalDue - half);
      await send(BORROWER, credit, creditCalldata.repay(id, v.totalDue)); // capped at what is still due
      v = await reader().loan(id, await now());
      expect(v).toMatchObject({
        state: "repaid",
        principal: 0n,
        collateral: 0n,
        repaid: 0n,
        borrower: getAddress(B),
        lender: getAddress(L),
      });

      expect(await bal(ETH, B)).toBe(b0.eth);
      expect(await bal(USD, B)).toBe(b0.usd - t.interest);
      expect(await bal(USD, L)).toBe(l0.usd + t.interest);
      expect(await bal(ETH, L)).toBe(l0.eth);
      expect(await bal(USD, credit)).toBe(0n);
      expect(await bal(ETH, credit)).toBe(0n);
      await mustRevert(BORROWER, credit, creditCalldata.repay(id, 1n), "WRONG_STATE");
    });

    it("default: claim only after maturity + grace, only by the lender; partial repayment stays with lender", async () => {
      const { t, id } = await activeLoan({ duration: 600n, gracePeriod: 300n, interest: 0n });
      await approve(BORROWER, USD, 100n);
      await send(BORROWER, credit, creditCalldata.repay(id, 100n));
      await mustRevert(LENDER, credit, creditCalldata.claim(id), "NOT_YET_CLAIMABLE");
      await warp(700);
      expect((await reader().loan(id, await now())).phase).toBe("in-grace");
      await mustRevert(LENDER, credit, creditCalldata.claim(id), "NOT_YET_CLAIMABLE");
      await warp(300);
      expect((await reader().loan(id, await now())).phase).toBe("claimable-default");
      await mustRevert(OTHER, credit, creditCalldata.claim(id), "NOT_PARTY");
      await mustRevert(BORROWER, credit, creditCalldata.claim(id), "NOT_PARTY");
      const before = await bal(ETH, accounts[LENDER]!);
      await send(LENDER, credit, creditCalldata.claim(id));
      expect(await bal(ETH, accounts[LENDER]!)).toBe(before + t.collateral);
      expect((await reader().loan(id, await now())).state).toBe("defaulted");
      await mustRevert(BORROWER, credit, creditCalldata.repay(id, 1n), "WRONG_STATE");
      await mustRevert(LENDER, credit, creditCalldata.claim(id), "WRONG_STATE");
    });

    it("a borrower can still cure during grace", async () => {
      const { t, id } = await activeLoan({ duration: 600n, gracePeriod: 300n });
      await warp(800);
      await approve(BORROWER, USD, t.principal + t.interest);
      await send(BORROWER, credit, creditCalldata.repay(id, t.principal + t.interest));
      expect((await reader().loan(id, await now())).state).toBe("repaid");
    });

    it("cancel refunds the creator only; expired requests cannot be taken; self-loans rejected", async () => {
      const t = await terms();
      const id = await openRequest(t);
      await approve(BORROWER, USD, t.principal);
      await mustRevert(BORROWER, credit, creditCalldata.take(id), "SELF_LOAN");
      await mustRevert(LENDER, credit, creditCalldata.cancel(id), "NOT_PARTY");
      await warp(4000);
      await approve(LENDER, USD, t.principal);
      await mustRevert(LENDER, credit, creditCalldata.take(id), "OFFER_EXPIRED");
      const before = await bal(ETH, accounts[BORROWER]!);
      await send(BORROWER, credit, creditCalldata.cancel(id));
      expect(await bal(ETH, accounts[BORROWER]!)).toBe(before + t.collateral);
      expect((await reader().loan(id, await now())).state).toBe("cancelled");
      await mustRevert(BORROWER, credit, creditCalldata.cancel(id), "WRONG_STATE");
      await mustRevert(LENDER, credit, creditCalldata.take(id), "WRONG_STATE");
    });

    it("lender offer -> accept -> third-party repay; principal escrowed until acceptance", async () => {
      const t = await terms();
      await approve(LENDER, USD, t.principal);
      await send(LENDER, credit, creditCalldata.openOffer(t, await now()));
      const id = await reader().loanCount();
      expect(await bal(USD, credit)).toBe(t.principal);
      expect((await reader().loan(id, await now())).kind).toBe("offer");
      await mustRevert(LENDER, credit, creditCalldata.take(id), "SELF_LOAN");
      const b0 = await bal(USD, accounts[BORROWER]!);
      await approve(BORROWER, ETH, t.collateral);
      await send(BORROWER, credit, creditCalldata.take(id));
      expect(await bal(USD, accounts[BORROWER]!)).toBe(b0 + t.principal);
      expect(await bal(USD, credit)).toBe(0n);
      expect(await bal(ETH, credit)).toBe(t.collateral);
      await approve(OTHER, USD, t.principal + t.interest);
      const e0 = await bal(ETH, accounts[BORROWER]!);
      await send(OTHER, credit, creditCalldata.repay(id, t.principal + t.interest));
      expect(await bal(ETH, accounts[BORROWER]!)).toBe(e0 + t.collateral);
    });

    it("offer cancel refunds the lender's principal", async () => {
      const t = await terms();
      await approve(LENDER, USD, t.principal);
      await send(LENDER, credit, creditCalldata.openOffer(t, await now()));
      const before = await bal(USD, accounts[LENDER]!);
      await mustRevert(BORROWER, credit, creditCalldata.cancel(1n), "NOT_PARTY");
      await send(LENDER, credit, creditCalldata.cancel(1n));
      expect(await bal(USD, accounts[LENDER]!)).toBe(before + t.principal);
    });

    it("isolation: one loan's default cannot touch another loan's collateral", async () => {
      const a = await terms({ duration: 600n, gracePeriod: 0n, collateral: parseUnits("1", 18) });
      const b = await terms({ collateral: parseUnits("2", 18) });
      const idA = await openRequest(a);
      const idB = await openRequest(b, OTHER);
      await approve(LENDER, USD, a.principal + b.principal);
      await send(LENDER, credit, creditCalldata.take(idA));
      await send(LENDER, credit, creditCalldata.take(idB));
      expect(await bal(ETH, credit)).toBe(a.collateral + b.collateral);
      await warp(700);
      await send(LENDER, credit, creditCalldata.claim(idA));
      await mustRevert(LENDER, credit, creditCalldata.claim(idB), "NOT_YET_CLAIMABLE");
      expect(await bal(ETH, credit)).toBe(b.collateral);
      expect((await reader().loansOf(accounts[LENDER]!, await now())).map((l) => l.id)).toEqual([
        2n,
        1n,
      ]);
    });

    it("rejects bad terms on-chain (zero/oversized amounts, same token, non-asset token, durations, openUntil, kind)", async () => {
      const t = await terms();
      await approve(BORROWER, ETH, t.collateral);
      const plain = accounts[OTHER]!;
      for (const over of [
        { principal: 0n },
        { collateral: 0n },
        { principal: 1n << 96n },
        { interest: 1n << 127n },
        { collateralToken: USD },
        { principalToken: plain },
        { duration: 59n },
        { duration: 3651n * 86400n },
        { gracePeriod: 30n * 86400n + 1n },
        { openUntil: 1n },
        { openUntil: 1n << 40n },
      ] as Partial<LoanTerms>[])
        await mustRevert(
          BORROWER,
          credit,
          creditCalldata.openUnchecked("request", { ...t, ...over }),
          "BAD_TERMS",
        );
      const badKind = ("0x4d371af2" +
        "0".repeat(63) +
        "2" +
        creditCalldata.openUnchecked("request", t).slice(74)) as Hex;
      await mustRevert(BORROWER, credit, badKind, "BAD_TERMS");
      expect(() => creditCalldata.openRequest({ ...t, principal: 0n }, 0n)).toThrow("PRINCIPAL");
      expect(() => creditCalldata.openRequest({ ...t, principalToken: plain }, 0n)).toThrow(
        "NOT_ASSET",
      );
    });

    it("boundary amounts: principal 2^96-1 and interest 2^127-1 repay exactly, no field overflow", async () => {
      const big = (1n << 96n) - 1n,
        bigI = (1n << 127n) - 1n;
      for (const i of [BORROWER, LENDER])
        await send(i, USD, tok("mint", [accounts[i], big + bigI]));
      await send(BORROWER, ETH, tok("mint", [accounts[BORROWER], big]));
      const { id } = await activeLoan({ principal: big, interest: bigI, collateral: big });
      await approve(BORROWER, USD, big + bigI);
      await send(BORROWER, credit, creditCalldata.repay(id, big));
      const v = await reader().loan(id, await now());
      expect(v.repaid).toBe(big);
      expect(v.outstanding).toBe(bigI);
      await send(BORROWER, credit, creditCalldata.repay(id, bigI));
      expect((await reader().loan(id, await now())).state).toBe("repaid");
      await mustRevert(BORROWER, credit, creditCalldata.repay(id, 1n), "WRONG_STATE");
    });

    it("rejects native value and unknown selectors", async () => {
      await expect(
        pub.call({
          account: accounts[BORROWER]!,
          to: credit,
          data: creditCalldata.take(1n),
          value: 1n,
        }),
      ).rejects.toThrow();
      await expect(
        pub.call({ account: accounts[BORROWER]!, to: credit, data: "0xdeadbeef" }),
      ).rejects.toThrow();
    });

    it("a token that returns false is treated as failure (no state change)", async () => {
      const bad = assetPrecompileAddress(2001);
      await place("FalseReturningAsset", bad);
      const abi = all.FalseReturningAsset!.abi;
      await send(
        BORROWER,
        bad,
        encodeFunctionData({ abi, functionName: "mint", args: [accounts[BORROWER], 10n ** 20n] }),
      );
      await send(BORROWER, bad, creditCalldata.approve(credit, 10n ** 18n));
      await send(BORROWER, bad, encodeFunctionData({ abi, functionName: "breakIt" }));
      await mustRevert(
        BORROWER,
        credit,
        creditCalldata.openRequest(
          await terms({ collateralToken: bad, collateral: 10n ** 18n }),
          await now(),
        ),
        "TOKEN_CALL_FAILED",
      );
      expect(await reader().loanCount()).toBe(0n);
    });

    it("reentrancy through a token callback is blocked (control: the same call works unnested)", async () => {
      const rt = assetPrecompileAddress(2002);
      await place("ReentrantAsset", rt);
      const abi = all.ReentrantAsset!.abi;
      // explicit gas: estimation can pick a limit where the caught inner call merely runs out of gas
      const call = (functionName: string, args: unknown[] = []) =>
        send(BORROWER, rt, encodeFunctionData({ abi, functionName, args }), 3_000_000n);
      await call("openAsSelf", [credit, USD, 10n ** 18n]); // loan 1: borrower = the token contract
      expect((await reader().loan(1n, await now())).borrower).toBe(getAddress(rt));
      await call("mint", [accounts[BORROWER], 10n ** 20n]);
      await send(BORROWER, rt, creditCalldata.approve(credit, 10n ** 18n));
      await call("arm", [credit, 1n]);
      await send(
        BORROWER,
        credit,
        creditCalldata.openRequest(
          await terms({ collateralToken: rt, collateral: 10n ** 18n }),
          await now(),
        ),
        3_000_000n,
      );
      expect(await pub.readContract({ address: rt, abi, functionName: "reentered" })).toBe(false);
      expect((await reader().loan(1n, await now())).state).toBe("open");
      await call("arm", [credit, 1n]);
      await call("poke");
      expect(await pub.readContract({ address: rt, abi, functionName: "reentered" })).toBe(true);
      expect((await reader().loan(1n, await now())).state).toBe("cancelled");
      expect(await bal(rt, credit)).toBe(10n ** 18n);
    });

    it("refinance plan executes as compared: new offer funds full repayment, old collateral returns", async () => {
      const B = accounts[BORROWER]!;
      const { t, id } = await activeLoan({ duration: 7n * 86400n });
      await warp(86400);
      // OTHER offers a longer loan large enough to repay principal + interest
      const offer = await terms({
        principal: t.principal + t.interest + 5n,
        interest: interestForApr(t.principal, 900n, 60n * 86400n),
        duration: 60n * 86400n,
        collateral: parseUnits("1.2", 18),
      });
      await approve(OTHER, USD, offer.principal);
      await send(OTHER, credit, creditCalldata.openOffer(offer, await now()));
      const offerId = await reader().loanCount();
      const nowS = await now();
      const cmp = compareCreditRefinancing({
        loan: await reader().loan(id, nowS),
        borrower: B,
        offers: [await reader().loan(offerId, nowS)],
        creditContract: credit,
        nowSec: nowS,
        balances: {
          principal: await bal(USD, B),
          collateral: { [ETH.toLowerCase()]: await bal(ETH, B) },
        },
      });
      expect(cmp.best).toBe(offerId);
      const opt = cmp.options[0]!;
      expect(opt.cashShortfall).toBe(0n);
      expect(opt.cashSurplus).toBe(5n);
      expect(opt.extensionSeconds).toBe(60n * 86400n - 6n * 86400n);
      const usd0 = await bal(USD, B);
      const eth0 = await bal(ETH, B);
      for (const st of opt.steps!) await send(BORROWER, st.to, st.data);
      expect((await reader().loan(id, await now())).state).toBe("repaid");
      const nl = await reader().loan(offerId, await now());
      expect(nl.state).toBe("active");
      expect(nl.borrower).toBe(getAddress(B));
      // net effect: +new principal - old outstanding in USD; -new collateral + old collateral in ETH
      expect((await bal(USD, B)) - usd0).toBe(offer.principal - (t.principal + t.interest));
      expect((await bal(ETH, B)) - eth0).toBe(t.collateral - offer.collateral);
    });

    it("refuses deployment on a chain other than local or Portaldot V3 testnet", async () => {
      await pub.request({ method: "anvil_setChainId" as never, params: [1] as never });
      try {
        await mustRevert(
          DEPLOYER,
          undefined as unknown as Address,
          all[impl]!.bytecode,
          "NOT_TEST_NETWORK",
        );
      } finally {
        await pub.request({ method: "anvil_setChainId" as never, params: [31337] as never });
      }
      await expect(
        pub.call({ account: accounts[DEPLOYER]!, data: all[impl]!.bytecode }),
      ).resolves.toBeDefined();
    });
  });
}

describe("calldata review", () => {
  it("decodes credit and asset calldata; refuses unlimited approvals", () => {
    expect(decodeCreditCall(creditCalldata.repay(7n, 5n))).toEqual({
      functionName: "repay",
      args: [7n, 5n],
    });
    expect(decodeCreditCall(creditCalldata.approve(USD, 5n))?.functionName).toBe("approve");
    expect(() => creditCalldata.approve(USD, 2n ** 256n - 1n)).toThrow("bounded");
    expect(decodeCreditCall("0xdeadbeef")).toBeNull();
  });
});
