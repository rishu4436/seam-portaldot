/** Offline portfolio load with real V3 metadata and synthetic account/pool state. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  chainInputsFromSnapshot,
  decodeRuntime,
  factsFromChainInputs,
  storageKey,
  type RpcSend,
} from "@seam/chain";
import { readV3Portfolio } from "../src/portaldot-portfolio.js";
import { portfolioRpc } from "../src/portfolio-rpc.js";

const evidence = (ext: string) =>
  readFileSync(
    new URL(`../../../evidence/v3-discovery/portaldot-v3-spec3002-${ext}`, import.meta.url),
    "utf8",
  ).trim();
const input = chainInputsFromSnapshot(
  JSON.parse(evidence("snapshot.json")),
  evidence("metadata.hex"),
);
const at = input.head.hash;
const account = "5ExjaoAwuDG42GbnX6GQBdhNugSv59nXj2HKiUXoS7qkhFV1";

function fakePortfolioNode() {
  const rt = decodeRuntime(factsFromChainInputs(input));
  const q = rt.decorated().query;
  const data = new Map<string, string>();
  function store(entry: typeof q.assets.asset, args: unknown[], value: unknown) {
    const type = rt.registry.createLookupType(entry.meta.type.asMap.value);
    data.set(storageKey(entry, ...args), rt.registry.createType(type, value).toHex());
  }
  store(q.system.account, [account], { data: { free: 100000000000000n } });
  for (let id = 1; id <= 40; id++) {
    store(q.assets.asset, [id], { minBalance: 1, supply: 10000 });
    if (id > 14) continue;
    store(q.assets.metadata, [id], { symbol: "TEST", decimals: 2 });
    store(q.assetConversion.pools, [[{ Native: null }, { WithId: id }]], { lpToken: 100 + id });
  }
  store(q.assets.account, [2, account], { balance: 300n });
  store(q.poolAssets.account, [101, account], { balance: 25n });
  store(q.poolAssets.asset, [101], { supply: 100n });
  const reserves =
    "0x" +
    Buffer.from(
      rt.registry.createType("Option<(u128,u128)>", ["10000000000000000", "10000"]).toU8a(),
    ).toString("hex");
  const methods: string[] = [];
  const send: RpcSend = async (method, params) => {
    methods.push(method);
    switch (method) {
      case "chain_getBlockHash":
        return input.genesisHash;
      case "chain_getFinalizedHead":
        return at;
      case "system_properties":
        return input.properties;
      case "state_getMetadata":
        return input.metadataHex;
      case "state_getRuntimeVersion":
        return input.runtimeVersion;
      case "chain_getHeader":
        return { number: input.head.number };
      case "state_getKeysPaged": {
        const [prefix, size, after] = params as [string, number, string | null];
        return [...data.keys()]
          .filter((k) => k.startsWith(prefix) && (!after || k > after))
          .sort()
          .slice(0, size);
      }
      case "state_getStorage":
        return data.get(String(params[0])) ?? null;
      case "state_queryStorageAt": {
        const keys = params[0] as string[];
        if (params[1] !== at || keys.length > 64) throw new Error("Unexpected batch");
        const changes = keys.map((k) => [k, data.get(k) ?? null]).reverse();
        return [{ block: at, changes }];
      }
      case "state_call":
        return reserves;
      default:
        throw new Error(method);
    }
  };
  return { send, methods };
}

describe("block-pinned portfolio reads", () => {
  it("values two pages of assets and 14 pools with one metadata fetch and bounded RPC volume", async () => {
    const { send, methods } = fakePortfolioNode();
    const p = await readV3Portfolio(send, account);
    expect(p.incomplete).toEqual([]);
    expect(p.block.hash).toBe(at);
    expect(p.lpPositions).toMatchObject([{ lpTokenId: 101, balance: 25n, supply: 100n }]);
    expect(p.valuation.netWorthWad).toBe(54n * 10n ** 18n);
    expect(methods.filter((m) => m === "state_getMetadata")).toHaveLength(1);
    expect(methods.filter((m) => m === "state_getKeysPaged")).toHaveLength(3);
    expect(methods.length).toBeLessThan(40);
  }, 30_000);

  it.each(["wrong block", "duplicate", "missing", "malformed", "unsupported"])(
    "discards a %s batch and recovers only from pinned individual reads",
    async (bad) => {
      const direct: unknown[][] = [];
      const send = portfolioRpc(async (method, args) => {
        if (method === "state_getStorage") {
          direct.push(args);
          return args[0] === "a" ? "0x11" : null;
        }
        if (bad === "unsupported") throw new Error("method not found");
        const changes = [
          ["a", "0xff"],
          ["b", "0xff"],
        ];
        if (bad === "duplicate") changes[1][0] = "a";
        if (bad === "missing") changes.pop();
        if (bad === "malformed") changes[0][1] = "bad";
        return [{ block: bad === "wrong block" ? "other" : at, changes }];
      });
      const values = await Promise.all(
        ["a", "b", "a"].map((k) => send("state_getStorage", [k, at])),
      );
      expect(values).toEqual(["0x11", null, "0x11"]);
      expect(direct).toEqual([
        ["a", at],
        ["b", at],
      ]);
    },
  );

  it("caps fallback fan-out, evicts failed keys and never reuses a key across blocks", async () => {
    let peak = 0;
    let busy = 0;
    let fail = true;
    const send = portfolioRpc(async (method, [key, block]) => {
      if (method === "state_queryStorageAt") throw new Error("unavailable");
      peak = Math.max(peak, ++busy);
      await Promise.resolve();
      busy--;
      if (key === "0" && fail) throw new Error("transient failure");
      return block === at ? "0x11" : "0x22";
    });
    const r = await Promise.allSettled(
      Array.from({ length: 32 }, (_, i) => send("state_getStorage", [String(i), at])),
    );
    expect(peak).toBeLessThanOrEqual(6);
    expect(r.filter((x) => x.status === "rejected")).toHaveLength(1);
    fail = false;
    expect(await send("state_getStorage", ["0", at])).toBe("0x11");
    expect(await send("state_getStorage", ["0", "0x" + "22".repeat(32)])).toBe("0x22");
  });
});
