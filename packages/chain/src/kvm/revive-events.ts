/**
 * Second log source for KVM contracts. Live finding (evidence/testnet-v3/kvm/indexer-live-*.json): eth-rpc's
 * eth_getLogs only returns logs of Ethereum-originated transactions. Events a contract emits during a Substrate-origin
 * `Revive.call` (a native sr25519 wallet using SEAM) appear ONLY as `Revive.ContractEmitted` in System.Events, and the
 * eth block shows zero transactions. An indexer that reads eth_getLogs alone silently misses them, so SEAM merges both.
 */
import type { IndexedLog } from "./log-indexer.js";

export interface ReviveEmittedRecord {
  /** Index of the record in System.Events of the block. */
  eventIndex: number;
  extrinsicIndex: number | null;
  contract: `0x${string}`;
  data: `0x${string}`;
  topics: `0x${string}`[];
}

export interface SourcedLog extends Omit<IndexedLog, "txHash" | "logIndex"> {
  source: "eth" | "substrate" | "both";
  substrateBlockHash?: `0x${string}`;
  txHash?: `0x${string}`;
  logIndex?: number;
  eventIndex?: number;
  extrinsicIndex?: number | null;
}

const lc = (s: string) => s.toLowerCase();
const sig = (a: { address?: string; contract?: string; topics: string[]; data: string }) =>
  `${lc(a.address ?? a.contract ?? "")}|${a.topics.map(lc).join(",")}|${lc(a.data)}`;

/**
 * Merges one finalized block's eth logs with its Revive.ContractEmitted records (already filtered to the wanted
 * contracts). Records are matched in order by (contract, topics, data); every unmatched record is a Substrate-origin
 * event. Keys stay unique and stable: eth logs keep chainId:blockHash:logIndex, Substrate-only events use
 * chainId:blockHash:e<eventIndex>.
 */
export function mergeBlockLogs(
  chainId: number,
  /** Live finding: the eth-rpc block hash differs from the Substrate block hash of the same number; both are kept. */
  block: { number: bigint; substrateHash: `0x${string}`; ethHash?: `0x${string}` },
  ethLogs: IndexedLog[],
  emitted: ReviveEmittedRecord[],
): SourcedLog[] {
  const pool = new Map<string, IndexedLog[]>();
  for (const l of ethLogs) {
    if (l.blockNumber !== block.number || (block.ethHash && lc(l.blockHash) !== lc(block.ethHash)))
      throw new Error(
        `eth log from block ${l.blockNumber}/${l.blockHash} merged into ${block.number}/${block.ethHash ?? "?"}`,
      );
    const k = sig(l);
    pool.set(k, [...(pool.get(k) ?? []), l]);
  }
  const out: SourcedLog[] = [];
  for (const e of emitted) {
    const k = sig(e);
    const match = pool.get(k)?.shift();
    if (match)
      out.push({
        ...match,
        source: "both",
        substrateBlockHash: block.substrateHash,
        eventIndex: e.eventIndex,
        extrinsicIndex: e.extrinsicIndex,
      });
    else
      out.push({
        key: `${chainId}:substrate:${lc(block.substrateHash)}:e${e.eventIndex}`,
        chainId,
        address: lc(e.contract) as `0x${string}`,
        topics: e.topics,
        data: e.data,
        blockNumber: block.number,
        blockHash: block.ethHash ?? block.substrateHash,
        substrateBlockHash: block.substrateHash,
        finalized: true,
        source: "substrate",
        eventIndex: e.eventIndex,
        extrinsicIndex: e.extrinsicIndex,
      });
  }
  // eth logs with no ContractEmitted counterpart are kept but flagged (should not happen on a consistent node)
  for (const rest of pool.values()) for (const l of rest) out.push({ ...l, source: "eth" });
  return out;
}
