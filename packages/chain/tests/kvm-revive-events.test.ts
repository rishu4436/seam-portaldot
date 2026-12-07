import { describe, expect, it } from "vitest";
import { mergeBlockLogs, type IndexedLog } from "../src/index.js";

const B = { number: 10n, substrateHash: "0x5b" as const, ethHash: "0xbb" as const };
const eth = (logIndex: number, data: `0x${string}`): IndexedLog => ({
  key: `1:0xbb:${logIndex}`,
  chainId: 1,
  address: "0xc0",
  topics: ["0xt"],
  data,
  blockNumber: 10n,
  blockHash: "0xbb",
  txHash: "0xtx",
  logIndex,
  finalized: true,
});
describe("mergeBlockLogs", () => {
  it("keeps Substrate-origin events that eth_getLogs does not return", () => {
    const r = mergeBlockLogs(
      1,
      B,
      [eth(0, "0x02")],
      [
        { eventIndex: 3, extrinsicIndex: 1, contract: "0xC0", data: "0x01", topics: ["0xt"] },
        { eventIndex: 7, extrinsicIndex: 2, contract: "0xc0", data: "0x02", topics: ["0xT"] },
      ],
    );
    expect(r.map((x) => [x.source, x.key])).toEqual([
      ["substrate", "1:substrate:0x5b:e3"],
      ["both", "1:0xbb:0"],
    ]);
  });
  it("matches duplicates in order and flags orphan eth logs", () => {
    const r = mergeBlockLogs(
      1,
      B,
      [eth(0, "0x01"), eth(1, "0x01"), eth(2, "0x09")],
      [
        { eventIndex: 1, extrinsicIndex: 1, contract: "0xc0", data: "0x01", topics: ["0xt"] },
        { eventIndex: 2, extrinsicIndex: 1, contract: "0xc0", data: "0x01", topics: ["0xt"] },
      ],
    );
    expect(r.map((x) => x.source)).toEqual(["both", "both", "eth"]);
    expect(r[1].logIndex).toBe(1);
  });
  it("refuses logs from another block", () => {
    expect(() => mergeBlockLogs(1, B, [{ ...eth(0, "0x01"), blockNumber: 11n }], [])).toThrow();
    expect(() => mergeBlockLogs(1, B, [{ ...eth(0, "0x01"), blockHash: "0xcc" }], [])).toThrow();
  });
});
