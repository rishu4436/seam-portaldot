import { describe, expect, it } from "vitest";
import {
  KvmAdapter,
  MemoryCursorStore,
  RpcError,
  V3_TESTNET_OBSERVED,
  httpJsonRpc,
  indexOnce,
  judgeSettlement,
  type JsonRpc,
} from "../src/index.js";

const FROM = "0x3ff56307212d525628832b35de2150ac04a0decf";
const TO = "0x635c63e571ed25dd498582cf3a7b6e6214616764";
const H = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as `0x${string}`;

function fakeRpc(
  handlers: Record<string, (p: unknown[]) => unknown>,
): JsonRpc & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async request<T>(m: string, p: unknown[] = []) {
      calls.push(m);
      const h = handlers[m];
      if (!h) throw new RpcError(m, -32601, "Method not found");
      return h(p) as T;
    },
  };
}

describe("KvmAdapter preflight", () => {
  const base = {
    eth_chainId: () => "0x190f1ca9",
    eth_call: () => "0x",
    eth_estimateGas: () => "0x1000",
    eth_gasPrice: () => "0x1b49",
    eth_getBalance: () => "0xde0b6b3a7640000",
  };
  it("passes and binds legacy fee fields", async () => {
    const a = new KvmAdapter(fakeRpc(base), {
      expectedChainId: 420420777,
      denomination: V3_TESTNET_OBSERVED,
    });
    const p = await a.preflight({ from: FROM, to: TO, data: "0x12345678", value: 10_000n });
    expect(p.ok).toBe(true);
    expect(p.feeFields).toEqual({
      type: "legacy",
      gas: 4096n,
      gasPrice: 6985n,
      chainId: 420420777,
    });
    expect(p.feeCeilingWei).toBe(4096n * 6985n);
    expect(a.feeCeilingPlanck(p)).toBe((4096n * 6985n + 9999n) / 10_000n);
    expect(
      KvmAdapter.feeFieldsMatch(p.feeFields!, {
        type: "legacy",
        gas: 4096n,
        gasPrice: 6985n,
        chainId: 420420777,
      }),
    ).toBe(true);
    expect(
      KvmAdapter.feeFieldsMatch(p.feeFields!, {
        type: "legacy",
        gas: 4095n,
        gasPrice: 6985n,
        chainId: 420420777,
      }),
    ).toBe(false);
    expect(
      KvmAdapter.feeFieldsMatch(p.feeFields!, {
        type: "eip1559",
        gas: 4096n,
        gasPrice: 6985n,
        chainId: 420420777,
      }),
    ).toBe(false);
  });
  it("blocks wrong chain, dust values, reverts and insufficient balance", async () => {
    const wrong = new KvmAdapter(fakeRpc({ ...base, eth_chainId: () => "0x1" }), {
      expectedChainId: 420420777,
      denomination: V3_TESTNET_OBSERVED,
    });
    expect((await wrong.preflight({ from: FROM, to: TO })).reasons.join()).toMatch(/wrong chain/);
    await expect(wrong.assertNetwork()).rejects.toThrow(/refusing/);
    const a = new KvmAdapter(fakeRpc(base), {
      expectedChainId: 420420777,
      denomination: V3_TESTNET_OBSERVED,
    });
    expect((await a.preflight({ from: FROM, to: TO, value: 10_001n })).reasons.join()).toMatch(
      /whole number/,
    );
    const rev = new KvmAdapter(
      fakeRpc({
        ...base,
        eth_call: () => {
          throw new RpcError("eth_call", 3, "execution reverted: ", "0x08c379a0");
        },
      }),
      { expectedChainId: 420420777, denomination: V3_TESTNET_OBSERVED },
    );
    const r = await rev.preflight({ from: FROM, to: TO });
    expect(r.ok).toBe(false);
    expect(r.simulation.revertData).toBe("0x08c379a0");
    expect(r.feeFields).toBeUndefined();
    const poor = new KvmAdapter(fakeRpc({ ...base, eth_getBalance: () => "0x1" }), {
      expectedChainId: 420420777,
      denomination: V3_TESTNET_OBSERVED,
    });
    expect((await poor.preflight({ from: FROM, to: TO })).reasons.join()).toMatch(/balance/);
  });
  it("does not swallow transport errors", async () => {
    const a = new KvmAdapter(
      fakeRpc({
        ...base,
        eth_call: () => {
          throw new RpcError("eth_call", "transport", "ECONNRESET");
        },
      }),
      { expectedChainId: 420420777, denomination: V3_TESTNET_OBSERVED },
    );
    await expect(a.preflight({ from: FROM, to: TO })).rejects.toThrow(/ECONNRESET/);
  });
});

describe("settlement statuses", () => {
  const tx = H(1);
  const rc = { status: "success" as const, blockNumber: 10n, blockHash: H(10) };
  it("orders submitted < included < finalized < outcome-verified", () => {
    expect(judgeSettlement({ txHash: tx, receipt: null, finalizedHead: 5n }).status).toBe(
      "submitted",
    );
    expect(
      judgeSettlement({ txHash: tx, receipt: rc, canonicalHashAtBlock: H(10), finalizedHead: 9n })
        .status,
    ).toBe("included");
    expect(
      judgeSettlement({ txHash: tx, receipt: rc, canonicalHashAtBlock: H(10), finalizedHead: 10n })
        .status,
    ).toBe("finalized");
    expect(
      judgeSettlement({
        txHash: tx,
        receipt: rc,
        finalizedHead: 12n,
        postcondition: { ok: true, detail: "x" },
      }).status,
    ).toBe("outcome-verified");
  });
  it("flags reverts, failed postconditions and reorgs", () => {
    expect(
      judgeSettlement({ txHash: tx, receipt: { ...rc, status: "reverted" }, finalizedHead: 12n })
        .status,
    ).toBe("failed");
    expect(
      judgeSettlement({
        txHash: tx,
        receipt: rc,
        finalizedHead: 12n,
        postcondition: { ok: false, detail: "balance" },
      }).status,
    ).toBe("recovery-required");
    expect(
      judgeSettlement({ txHash: tx, receipt: rc, canonicalHashAtBlock: H(11), finalizedHead: 12n })
        .status,
    ).toBe("recovery-required");
    expect(
      judgeSettlement({ txHash: tx, receipt: null, finalizedHead: 12n, previouslyIncluded: true })
        .status,
    ).toBe("recovery-required");
  });
  it("KvmAdapter.settle reads receipt, finality and canonical hash", async () => {
    const a = new KvmAdapter(
      fakeRpc({
        eth_getTransactionReceipt: () => ({ status: "0x1", blockNumber: "0xa", blockHash: H(10) }),
        eth_getBlockByNumber: (p) =>
          p[0] === "finalized" ? { number: "0xc", hash: H(12) } : { number: "0xa", hash: H(10) },
      }),
      { expectedChainId: 420420777, denomination: V3_TESTNET_OBSERVED },
    );
    expect((await a.settle(tx, async () => ({ ok: true, detail: "loan repaid" }))).status).toBe(
      "outcome-verified",
    );
    expect((await a.settle(tx)).status).toBe("finalized");
  });
});

describe("durable log indexer", () => {
  const mk = (
    finalized: number,
    logsByRange: (from: number, to: number) => unknown[],
    fail = { n: 0 },
  ) =>
    fakeRpc({
      eth_getBlockByNumber: (p) =>
        p[0] === "finalized"
          ? { number: `0x${finalized.toString(16)}` }
          : { hash: H(Number(BigInt(p[0] as string))) },
      eth_getLogs: (p) => {
        if (fail.n > 0) {
          fail.n--;
          throw new RpcError("eth_getLogs", "transport", "timeout");
        }
        const f = p[0] as { fromBlock: string; toBlock: string };
        return logsByRange(Number(BigInt(f.fromBlock)), Number(BigInt(f.toBlock)));
      },
    });
  const log = (b: number, i: number) => ({
    address: TO,
    topics: [H(0xaa)],
    data: "0x",
    blockNumber: `0x${b.toString(16)}`,
    blockHash: H(b),
    transactionHash: H(1000 + b),
    logIndex: `0x${i.toString(16)}`,
  });
  const all = [log(101, 0), log(101, 1), log(150, 0), log(205, 3)];
  const byRange = (f: number, t: number) =>
    all.filter((l) => Number(BigInt(l.blockNumber)) >= f && Number(BigInt(l.blockNumber)) <= t);

  it("indexes bounded finalized ranges, advances the cursor with the events, and is idempotent across restarts", async () => {
    const store = new MemoryCursorStore();
    const rpc = mk(210, byRange);
    const a = await indexOnce({
      rpc,
      store,
      stream: "credit",
      chainId: 420420777,
      filter: { address: TO },
      startBlock: 100n,
      maxRange: 60n,
    });
    expect(a).toMatchObject({ from: 100n, to: 159n });
    expect(a!.events.map((e) => e.key)).toEqual([
      `420420777:${H(101)}:0`,
      `420420777:${H(101)}:1`,
      `420420777:${H(150)}:0`,
    ]);
    // "restart": new loop, same store
    const b = await indexOnce({
      rpc,
      store,
      stream: "credit",
      chainId: 420420777,
      filter: { address: TO },
      startBlock: 100n,
      maxRange: 60n,
    });
    expect(b).toMatchObject({ from: 160n, to: 210n });
    expect(store.events.size).toBe(4);
    expect(
      await indexOnce({
        rpc,
        store,
        stream: "credit",
        chainId: 420420777,
        filter: { address: TO },
        startBlock: 100n,
      }),
    ).toBeNull();
    // replaying a range (e.g. after a crash before ack) does not duplicate
    await store.commit("credit", 210n, a!.events);
    expect(store.events.size).toBe(4);
  });
  it("never advances the cursor on RPC failure or non-canonical logs", async () => {
    const store = new MemoryCursorStore();
    const fail = { n: 1 };
    const rpc = mk(210, byRange, fail);
    await expect(
      indexOnce({ rpc, store, stream: "s", chainId: 1, filter: {}, startBlock: 100n }),
    ).rejects.toThrow(/timeout/);
    expect(await store.get("s")).toBeNull();
    const bad = fakeRpc({
      eth_getBlockByNumber: (p) => (p[0] === "finalized" ? { number: "0xd2" } : { hash: H(999) }),
      eth_getLogs: () => [log(101, 0)],
    });
    await expect(
      indexOnce({ rpc: bad, store, stream: "s", chainId: 1, filter: {}, startBlock: 100n }),
    ).rejects.toThrow(/not canonical/);
    expect(await store.get("s")).toBeNull();
  });
});

describe("httpJsonRpc", () => {
  it("maps JSON-RPC errors and transport failures", async () => {
    const ok = httpJsonRpc("http://x", {
      fetchImpl: (async () =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1" }))) as typeof fetch,
    });
    expect(await ok.request("eth_chainId")).toBe("0x1");
    const err = httpJsonRpc("http://x", {
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32601, message: "Method not found" },
          }),
        )) as typeof fetch,
    });
    await expect(err.request("eth_newFilter")).rejects.toMatchObject({
      code: -32601,
      isMethodMissing: true,
    });
    const dead = httpJsonRpc("http://x", {
      fetchImpl: (async () => {
        throw new Error("ENOTFOUND");
      }) as typeof fetch,
    });
    await expect(dead.request("eth_chainId")).rejects.toMatchObject({ code: "transport" });
  });
});
