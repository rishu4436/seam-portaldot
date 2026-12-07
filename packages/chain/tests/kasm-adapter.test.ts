import { describe, expect, it } from "vitest";
import {
  decodeInkResult,
  inkInput,
  inkSelector,
  judgeKasmReceipt,
  KasmAdapter,
  requireRoute,
  scaleBool,
  type KasmDryRun,
} from "../src/index.js";

const dry = (o: Partial<KasmDryRun>): KasmDryRun => ({
  gasConsumed: { refTime: 10n, proofSize: 2n },
  gasRequired: { refTime: 100n, proofSize: 20n },
  storageDeposit: 0n,
  reverted: false,
  data: "0x00",
  ...o,
});

describe("KASM encoding", () => {
  it("ink! selectors are blake2_256(label)[0..4] (flipper reference values)", () => {
    expect(inkSelector("flip")).toBe("0x633aa551");
    expect(inkSelector("get")).toBe("0x2f865bd9");
    expect(inkSelector("new")).toBe("0x9bae9d5e");
  });
  it("encodes selector ++ SCALE args", () => {
    expect(inkInput(inkSelector("new"), scaleBool(true))).toBe("0x9bae9d5e01");
  });
  it("tells LangError, user Err and Ok apart", () => {
    expect(decodeInkResult("0x0001", { fallible: true })).toEqual({
      lang: "ok",
      inner: "err",
      payload: "0x01",
    });
    expect(decodeInkResult("0x0000", { fallible: true })).toEqual({
      lang: "ok",
      inner: "ok",
      payload: "0x00",
    });
    expect(decodeInkResult("0x0001")).toEqual({ lang: "ok", payload: "0x01" }); // get() -> true
    expect(decodeInkResult("0x0101").lang).toBe("lang-error");
    expect(decodeInkResult("0x").lang).toBe("lang-error");
  });
});

describe("KASM receipts", () => {
  it("collects emitted events, instantiation and failure", () => {
    const r = judgeKasmReceipt([
      { section: "contracts", method: "CodeStored", data: ["0xaa"] },
      { section: "contracts", method: "Instantiated", data: { deployer: "5A", contract: "5C" } },
      {
        section: "contracts",
        method: "ContractEmitted",
        data: ["5C", "0x01"],
        topics: ["0xt1"] as never,
      },
      { section: "balances", method: "Reserved", data: ["5A", 1] },
    ]);
    expect(r.dispatchOk).toBe(true);
    expect(r.codeStored).toEqual(["0xaa"]);
    expect(r.instantiated).toEqual([{ deployer: "5A", contract: "5C" }]);
    expect(r.emitted[0]).toEqual({ contract: "5C", data: "0x01", topics: ["0xt1"] });
    expect(r.depositEvents).toHaveLength(1);
    const f = judgeKasmReceipt(
      [{ section: "system", method: "ExtrinsicFailed", data: [] }],
      "Contracts.ContractReverted",
    );
    expect(f).toMatchObject({ dispatchOk: false, dispatchError: "Contracts.ContractReverted" });
  });
});

describe("KasmAdapter preflight", () => {
  const rt = (r: KasmDryRun) => ({
    call: async () => r,
    instantiate: async () => r,
    uploadCode: async () => ({ codeHash: "0x01" as const, deposit: 5n }),
  });
  it("refuses reverts and dispatch errors; binds limits with weight margin and exact deposit", async () => {
    expect(
      (await new KasmAdapter(rt(dry({ reverted: true }))).preflightCall("a", "c", "0x00")).ok,
    ).toBe(false);
    expect(
      (
        await new KasmAdapter(rt(dry({ dispatchError: "Contracts.OutOfGas" }))).preflightCall(
          "a",
          "c",
          "0x00",
        )
      ).reasons[0],
    ).toMatch(/OutOfGas/);
    const ok = await new KasmAdapter(rt(dry({ storageDeposit: 7n }))).preflightInstantiate(
      "a",
      { upload: "0x00" },
      "0x",
      "0x",
    );
    expect(ok.limits).toEqual({
      gasLimit: { refTime: 120n, proofSize: 24n },
      storageDepositLimit: 7n,
    });
    expect((await new KasmAdapter(rt(dry({}))).preflightUpload("a", "0x00")).ok).toBe(true);
  });
});

describe("route separation", () => {
  it("is fail-closed unless the route is verified", () => {
    expect(() => requireRoute("kasm", {})).toThrow(/not-verified/);
    expect(() => requireRoute("kasm", { kasm: "blocked" })).toThrow(/blocked/);
    expect(requireRoute("kvm", { kvm: "verified" }).adapter).toBe("KvmAdapter");
  });
});
