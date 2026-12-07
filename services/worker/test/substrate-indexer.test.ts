import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChainEventStore, freshTestDb, testDatabaseUrl, type Db } from "@seam/db";
import {
  RecoveryRequiredError,
  SubstrateEventIndexer,
  type SubstrateSource,
} from "../src/index.js";

const C = "0x635c63e571ed25dd498582cf3a7b6e6214616764";
const G = "0xd4f9";
function fake(head: number) {
  const st = { head, genesis: G, hashes: new Map<number, string>(), calls: 0 };
  const h = (n: number) => st.hashes.get(n) ?? `0x${n.toString(16).padStart(8, "0")}`;
  const src: SubstrateSource = {
    genesisHash: async () => st.genesis,
    finalizedHead: async () => ({ number: st.head, hash: h(st.head) }),
    blockHash: async (n) => h(n),
    reviveEvents: async (hash) => {
      st.calls += 1;
      const n = parseInt(hash, 16);
      if (n % 5 !== 0) return [];
      return [
        { eventIndex: 2, extrinsicIndex: 1, contract: C, topics: ["0xc779"], data: "0x01" },
        {
          eventIndex: 3,
          extrinsicIndex: 1,
          contract: "0x000c4f3300000000000000000000000000010000",
          topics: ["0xddf2"],
          data: "0x",
        },
      ];
    },
  };
  return { st, src };
}

const url = testDatabaseUrl();
const d = url ? describe : describe.skip;
d("Substrate Revive.ContractEmitted indexer on a real Postgres", () => {
  let db: Db & { schema: string };
  beforeAll(async () => {
    db = await freshTestDb(url!, "sx");
  });
  afterAll(async () => {
    await db?.close();
  });

  it("indexes finalized System.Events for the watched contract only, in bounded batches, resumable, idempotent", async () => {
    const store = new ChainEventStore(db);
    const { st, src } = fake(57);
    const mk = () =>
      new SubstrateEventIndexer({
        stream: "sub",
        genesisHash: G,
        chainLabel: "portaldot-v3",
        source: src,
        store,
        contracts: [C],
        startBlock: 1,
        batchBlocks: 10,
        maxBatchesPerTick: 3,
      });
    expect(await mk().tick()).toMatchObject({
      from: 1,
      to: 30,
      blocks: 30,
      newEvents: 6,
      caughtUp: false,
    });
    expect(await mk().tick()).toMatchObject({ from: 31, to: 57, newEvents: 5, caughtUp: true });
    expect(await mk().tick()).toMatchObject({ blocks: 0, newEvents: 0, caughtUp: true });
    const ev = await store.events("sub", "finalized");
    expect(ev).toHaveLength(11);
    expect(ev[0]).toMatchObject({
      blockNumber: 5,
      logIndex: 2,
      txHash: "ext:5-1",
      contract: C,
      chainId: "portaldot-v3",
    });
    st.hashes.set(57, "0xbad");
    await expect(mk().tick()).rejects.toBeInstanceOf(RecoveryRequiredError);
    st.hashes.clear();
    st.genesis = "0x1234";
    await expect(mk().tick()).rejects.toThrow(/genesis/);
  });
});
