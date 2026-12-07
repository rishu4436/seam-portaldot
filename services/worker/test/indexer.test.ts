import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChainEventStore, freshTestDb, testDatabaseUrl, type Db } from "@seam/db";
import { KvmLogIndexer, RecoveryRequiredError, type EthRpc } from "../src/index.js";

const C = "0x635c63e571ed25dd498582cf3a7b6e6214616764";
/** Small fake KVM node: blocks 0..head, finality lags by 2, logs every 7th block. */
function fakeChain(head: number) {
  const chain = {
    head,
    lag: 2,
    chainId: 420420777,
    calls: 0,
    failNext: 0,
    hash: (n: number) => `0x${n.toString(16).padStart(64, "0")}`,
    reorgHash: new Map<number, string>(),
  };
  const h = (n: number) => chain.reorgHash.get(n) ?? chain.hash(n);
  const rpc: EthRpc = async (method, params) => {
    chain.calls += 1;
    if (chain.failNext > 0) {
      chain.failNext -= 1;
      throw new Error("503");
    }
    if (method === "eth_chainId") return `0x${chain.chainId.toString(16)}`;
    if (method === "eth_getBlockByNumber") {
      const t = params[0] as string;
      const n =
        t === "latest" ? chain.head : t === "finalized" ? chain.head - chain.lag : parseInt(t, 16);
      return { number: `0x${n.toString(16)}`, hash: h(n) };
    }
    if (method === "eth_getLogs") {
      const f = params[0] as { fromBlock: string; toBlock: string };
      const out = [];
      for (let n = parseInt(f.fromBlock, 16); n <= parseInt(f.toBlock, 16); n += 1)
        if (n % 7 === 0)
          out.push({
            address: C,
            blockHash: h(n),
            blockNumber: `0x${n.toString(16)}`,
            data: "0x",
            logIndex: "0x0",
            topics: ["0xabc"],
            transactionHash: `0x${(n + 1).toString(16)}`,
          });
      return out;
    }
    throw new Error(method);
  };
  return { chain, rpc };
}

const url = testDatabaseUrl();
const d = url ? describe : describe.skip;

d("KVM finalized event indexer (§37.6) on a real Postgres", () => {
  let db: Db & { schema: string };
  beforeAll(async () => {
    db = await freshTestDb(url!, "ix");
  });
  afterAll(async () => {
    await db?.close();
  });

  it("indexes only finalized blocks in bounded ranges, backfills gaps, is idempotent across restarts", async () => {
    const store = new ChainEventStore(db);
    const { chain, rpc } = fakeChain(100);
    const mk = () =>
      new KvmLogIndexer({
        stream: "s1",
        chainId: 420420777,
        rpc,
        store,
        addresses: [C],
        startBlock: 10,
        maxRange: 25,
        maxRangesPerTick: 2,
        provisional: true,
      });
    const t1 = await mk().tick();
    expect(t1).toMatchObject({ finalizedHead: 98, from: 10, to: 59, ranges: 2, caughtUp: false });
    // "restart" with a new indexer object: continues from the durable cursor
    const t2 = await mk().tick();
    expect(t2).toMatchObject({ from: 60, to: 98, caughtUp: true });
    const fin = await store.events("s1", "finalized");
    expect(fin.map((e) => e.blockNumber)).toEqual([
      14, 21, 28, 35, 42, 49, 56, 63, 70, 77, 84, 91, 98,
    ]);
    // nothing new: no duplicates
    expect((await mk().tick()).newEvents).toBe(0);
    // provisional head events (99,100 have none; extend to 105 -> 105 is provisional)
    chain.head = 105;
    const t3 = await mk().tick();
    expect(t3).toMatchObject({ finalizedHead: 103, newEvents: 0, provisional: 1 });
    expect((await store.events("s1", "provisional")).map((e) => e.blockNumber)).toEqual([105]);
    // reorg of the provisional block 105, then it finalizes on a different hash
    chain.reorgHash.set(105, `0x${"f".repeat(64)}`);
    chain.head = 107;
    await mk().tick();
    expect((await store.events("s1", "orphaned")).map((e) => e.blockNumber)).toEqual([105]);
    expect((await store.events("s1", "finalized")).at(-1)).toMatchObject({
      blockNumber: 105,
      blockHash: `0x${"f".repeat(64)}`,
    });
  });

  it("refuses a changed finalized hash or a wrong chain (recovery-required), surfaces RPC errors", async () => {
    const store = new ChainEventStore(db);
    const { chain, rpc } = fakeChain(50);
    const ix = new KvmLogIndexer({
      stream: "s2",
      chainId: 420420777,
      rpc,
      store,
      addresses: [C],
      startBlock: 0,
    });
    await ix.tick();
    chain.failNext = 1;
    await expect(ix.tick()).rejects.toThrow(/503/);
    chain.reorgHash.set(48, "0xdead");
    await expect(ix.tick()).rejects.toBeInstanceOf(RecoveryRequiredError);
    chain.reorgHash.clear();
    chain.chainId = 1;
    await expect(ix.tick()).rejects.toThrow(/chain id/);
    expect(await store.cursor("s2")).toMatchObject({ finalizedBlock: 48 });
  });
});
