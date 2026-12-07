/** SubstrateSource over @polkadot/api (WebSocket or HTTP). Metadata-driven decoding of System.Events. */
import { ApiPromise, HttpProvider, WsProvider } from "@polkadot/api";
import {
  SubstrateEventIndexer,
  type SubstrateSource,
  type ReviveEventRecord,
} from "./substrate-indexer.js";

export async function polkadotSource(
  url: string,
): Promise<SubstrateSource & { close: () => Promise<void> }> {
  const provider = url.startsWith("ws") ? new WsProvider(url, 5_000) : new HttpProvider(url);
  const api = await ApiPromise.create({ provider, noInitWarn: true, throwOnConnect: false });
  const toHex = (v: unknown) => String((v as { toHex?: () => string }).toHex?.() ?? v);
  return {
    genesisHash: async () => api.genesisHash.toHex(),
    finalizedHead: async () => {
      const h = await api.rpc.chain.getFinalizedHead();
      const hdr = await api.rpc.chain.getHeader(h);
      return { number: hdr.number.toNumber(), hash: h.toHex() };
    },
    blockHash: async (n) => (await api.rpc.chain.getBlockHash(n)).toHex(),
    reviveEvents: async (hash) => {
      const at = await api.at(hash);
      const records = (await at.query.system.events()) as unknown as {
        phase: { isApplyExtrinsic: boolean; asApplyExtrinsic: { toNumber(): number } };
        event: { section: string; method: string; data: unknown[] & Record<string, unknown> };
      }[];
      const out: ReviveEventRecord[] = [];
      records.forEach((r, i) => {
        if (r.event.section !== "revive" || r.event.method !== "ContractEmitted") return;
        const d = r.event.data as unknown as {
          contract?: unknown;
          data?: unknown;
          topics?: unknown[];
        } & unknown[];
        const contract = toHex(d.contract ?? d[0]);
        const data = toHex(d.data ?? d[1]);
        const topics = ((d.topics ?? d[2]) as unknown[]).map(toHex);
        out.push({
          eventIndex: i,
          ...(r.phase.isApplyExtrinsic
            ? { extrinsicIndex: r.phase.asApplyExtrinsic.toNumber() }
            : {}),
          contract,
          topics,
          data,
        });
      });
      return out;
    },
    close: () => api.disconnect(),
  };
}

/** Build a SubstrateEventIndexer whose node connection is opened on first tick (and reopened after errors). */
export function lazySubstrateIndexer(
  url: string,
  o: Omit<import("./substrate-indexer.js").SubstrateIndexerOptions, "source" | "store">,
): (store: import("./indexer.js").IndexerStore) => {
  tick(): Promise<import("./substrate-indexer.js").SubstrateTick>;
} {
  return (store) => {
    let src: (SubstrateSource & { close: () => Promise<void> }) | undefined;
    return {
      async tick() {
        src ??= await polkadotSource(url);
        try {
          return await new SubstrateEventIndexer({ ...o, source: src, store }).tick();
        } catch (e) {
          await src.close().catch(() => {});
          src = undefined;
          throw e;
        }
      },
    };
  };
}
