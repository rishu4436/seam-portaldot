/** Offline: real V3 spec 3002 metadata; calls are encoded, decoded and analyzed by Shield. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  chainInputsFromSnapshot,
  decodeRuntime,
  factsFromChainInputs,
  nativeSwapCall,
  type SnapshotJson,
} from "@seam/chain";
import { analyzeTransaction } from "@seam/shield";
import { decodeCallForShield } from "../src/index.js";

const ev = (n: string) =>
  fileURLToPath(new URL(`../../../evidence/v3-discovery/${n}`, import.meta.url));
const facts = factsFromChainInputs(
  chainInputsFromSnapshot(
    JSON.parse(readFileSync(ev("portaldot-v3-spec3002-snapshot.json"), "utf8")) as SnapshotJson,
    readFileSync(ev("portaldot-v3-spec3002-metadata.hex"), "utf8").trim(),
  ),
);
const ME = "5ExjaoAwuDG42GbnX6GQBdhNugSv59nXj2HKiUXoS7qkhFV1";
const OTHER = "5FExKxLCNpHZVvkjwa9cphHFH4kkjMsbgnav9KL7QgD3NbfG";
const encode = (section: string, method: string, args: unknown[]) =>
  (
    decodeRuntime(facts).decorated().tx as unknown as Record<
      string,
      Record<string, (...a: unknown[]) => { toHex(): string }>
    >
  )[section][method](...args).toHex();
const ctx = {
  signer: ME,
  chain: { genesisHash: "0xg", specName: "portaldot-v3", specVersion: 3002 },
  expected: { genesisHash: "0xg", specName: "portaldot-v3", specVersion: 3002 },
  balances: { native: 10n ** 17n, "asset:8801000": 10n ** 13n },
  fee: { estimate: 10n ** 12n, limit: 10n ** 13n },
  nowSeconds: 0,
  allow: {},
};

describe("decodeCallForShield (V3 spec 3002 metadata)", () => {
  it("decodes a native swap into runtime names and passes Shield", () => {
    const hex = nativeSwapCall(facts, {
      assetId: 8801000,
      reverse: false,
      amountIn: "5000000000000",
      minOut: "468163290606",
      signer: ME,
    });
    const d = decodeCallForShield(facts, hex);
    expect(d).toMatchObject({
      pallet: "AssetConversion",
      method: "swap_exact_tokens_for_tokens",
      args: { amount_in: "5000000000000", amount_out_min: "468163290606", send_to: ME },
    });
    const a = analyzeTransaction([d], ctx);
    expect(a.decision).toBe("allow");
    expect(a.effects[0].purpose).toBe("Swap native for asset:8801000");
  });

  it("decodes approvals and liquidity calls; Shield blocks unlimited approvals", () => {
    const max = 2n ** 128n - 1n;
    const ap = decodeCallForShield(
      facts,
      encode("assets", "approveTransfer", [8801000, { Id: OTHER }, max]),
    );
    expect(ap.args).toMatchObject({ id: "8801000", amount: max.toString() });
    expect(analyzeTransaction([ap], ctx).findings.map((f) => f.code)).toEqual([
      "UNLIMITED_APPROVAL",
      "UNKNOWN_DELEGATE",
    ]);
    const add = decodeCallForShield(
      facts,
      encode("assetConversion", "addLiquidity", [
        { Native: null },
        { WithId: 8801000 },
        100,
        10,
        99,
        9,
        ME,
      ]),
    );
    expect(add.args).toMatchObject({ amount1_desired: "100", mint_to: ME });
    expect(analyzeTransaction([add], ctx).decision).toBe("allow");
    const steal = decodeCallForShield(facts, encode("balances", "transferKeepAlive", [OTHER, 5]));
    expect(analyzeTransaction([steal], ctx).findings[0].code).toBe("UNAUTHORIZED_RECIPIENT");
  });

  it("explains each call inside a batch", () => {
    const t = decodeRuntime(facts).decorated().tx as unknown as Record<
      string,
      Record<string, (...a: unknown[]) => unknown>
    >;
    const batch = decodeCallForShield(
      facts,
      (
        t.utility.batchAll([
          t.balances.transferKeepAlive(ME, 1),
          t.assets.transfer(8801000, ME, 2),
        ]) as { toHex(): string }
      ).toHex(),
    );
    expect(batch.method).toBe("batch_all");
    const a = analyzeTransaction([batch], ctx);
    expect(a.decision).toBe("allow");
    expect(a.totals.spends).toEqual({ native: 1n, "asset:8801000": 2n });
  });
});
