/** Offline: real V3 spec 3002 metadata. Revoke-call building, call decoding and the approvals key layout. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  cancelApprovalCall,
  chainInputsFromSnapshot,
  decodeNativeCall,
  factsFromChainInputs,
  listNativeAssetIds,
  nativeSwapCall,
  readNativeApprovals,
  type SnapshotJson,
} from "../src/index.js";

const ev = (n: string) =>
  fileURLToPath(new URL(`../../../evidence/v3-discovery/${n}`, import.meta.url));
const snap = JSON.parse(
  readFileSync(ev("portaldot-v3-spec3002-snapshot.json"), "utf8"),
) as SnapshotJson;
const facts = factsFromChainInputs(
  chainInputsFromSnapshot(
    snap,
    readFileSync(ev("portaldot-v3-spec3002-metadata.hex"), "utf8").trim(),
  ),
);
const ME = "5ExjaoAwuDG42GbnX6GQBdhNugSv59nXj2HKiUXoS7qkhFV1";
const OTHER = "5FExKxLCNpHZVvkjwa9cphHFH4kkjMsbgnav9KL7QgD3NbfG";

describe("native approvals helpers (V3 spec 3002 metadata)", () => {
  it("builds Assets.cancel_approval and decodes it back", () => {
    const hex = cancelApprovalCall(facts, 8801000, OTHER);
    const d = decodeNativeCall(facts, hex);
    expect(d.pallet).toBe("Assets");
    expect(d.method).toBe("cancel_approval");
    expect(String(d.args.id)).toBe("8801000");
  });
  it("decodes a native swap and refuses malformed call data", () => {
    const hex = nativeSwapCall(facts, {
      assetId: 8801000,
      reverse: false,
      amountIn: "5000000000000",
      minOut: "1",
      signer: ME,
    });
    expect(decodeNativeCall(facts, hex)).toMatchObject({
      pallet: "AssetConversion",
      method: "swap_exact_tokens_for_tokens",
      args: { amount_in: "5000000000000", amount_out_min: "1" },
    });
    expect(() => decodeNativeCall(facts, "hello")).toThrow(/hex/);
    expect(() => decodeNativeCall(facts, hex + "00")).toThrow();
  });
  it("refuses non-native delegates and bad asset ids", () => {
    expect(() => cancelApprovalCall(facts, -1, OTHER)).toThrow(/asset/);
    expect(() => cancelApprovalCall(facts, 1, "0x" + "11".repeat(20))).toThrow();
  });
  it("scans approvals by key prefix and decodes amount and deposit", async () => {
    const calls: string[] = [];
    const block = { number: 1, hash: ("0x" + "ab".repeat(32)) as `0x${string}` };
    let prefix = "";
    const send = async (m: string, p: unknown[]) => {
      calls.push(m);
      if (m === "state_getKeysPaged") {
        prefix = p[0] as string;
        // one approval to a delegate whose AccountId32 is 0x22..22
        return [prefix + "33".repeat(16) + "22".repeat(32)];
      }
      if (m === "state_getStorage")
        // Approval { amount: u128 = 1000, deposit: u128 = 5 }
        return "0x" + "e8030000000000000000000000000000" + "05000000000000000000000000000000";
      throw new Error("unexpected " + m);
    };
    const r = await readNativeApprovals(send, { facts, block }, ME, [8801000]);
    expect(r.complete).toBe(true);
    expect(r.approvals).toHaveLength(1);
    expect(r.approvals[0]).toMatchObject({ assetId: 8801000, amount: "1000", deposit: "5" });
    expect(r.approvals[0]!.delegate).toMatch(/^5/);
    expect(calls).toEqual(["state_getKeysPaged", "state_getStorage"]);
    await expect(readNativeApprovals(send, { facts, block }, ME, [-1])).rejects.toThrow();
  });
});

describe("listNativeAssetIds", () => {
  it("decodes ids from Assets.Asset keys and reports truncation", async () => {
    const block = { number: 1, hash: ("0x" + "ab".repeat(32)) as `0x${string}` };
    const send = async (m: string, p: unknown[]) => {
      expect(m).toBe("state_getKeysPaged");
      const prefix = p[0] as string;
      // ids 7777 (0x1e61) and 8801000 (0x864ae8), little-endian after a 16-byte hash
      return [prefix + "00".repeat(16) + "611e0000", prefix + "11".repeat(16) + "e84a8600"];
    };
    expect(await listNativeAssetIds(send, { facts, block })).toEqual({
      ids: [7777, 8801000],
      complete: true,
    });
    expect((await listNativeAssetIds(send, { facts, block }, 1)).complete).toBe(false);
  });
});
