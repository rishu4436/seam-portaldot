/** SubstrateSource over @polkadot/api (WebSocket or HTTP). Metadata-driven decoding of System.Events. */
import { ApiPromise, HttpProvider, WsProvider } from "@polkadot/api";
import {
  SubstrateEventIndexer,
  type SubstrateSource,
  type ReviveEventRecord,
} from "./substrate-indexer.js";

/** Reject when `p` does not settle within `ms` (a dropped WebSocket can leave requests pending forever). */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, rej) => {
      t = setTimeout(() => rej(new Error(`${what} timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(t));
}

export async function polkadotSource(
  url: string,
  callTimeoutMs = 30_000,
): Promise<SubstrateSource & { close: () => Promise<void> }> {
  const provider = url.startsWith("ws") ? new WsProvider(url, 5_000) : new HttpProvider(url);
  const api = await withTimeout(
    ApiPromise.create({ provider, noInitWarn: true, throwOnConnect: false }),
    callTimeoutMs * 2,
    "substrate connect",
  ).catch(async (e: unknown) => {
    await provider.disconnect().catch(() => {});
    throw e;
  });
  const toHex = (v: unknown) => String((v as { toHex?: () => string }).toHex?.() ?? v);
  const raw: SubstrateSource = {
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
  };
  const ms = callTimeoutMs;
  return {
    genesisHash: () => withTimeout(raw.genesisHash(), ms, "genesisHash"),
    finalizedHead: () => withTimeout(raw.finalizedHead(), ms, "finalizedHead"),
    blockHash: (n) => withTimeout(raw.blockHash(n), ms, `blockHash(${n})`),
    reviveEvents: (h) => withTimeout(raw.reviveEvents(h), ms, `events(${h.slice(0, 10)})`),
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
