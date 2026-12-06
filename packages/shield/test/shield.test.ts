import { describe, expect, it } from "vitest";
import {
  analyzeTransaction,
  evaluatePositions,
  type AnalysisContext,
  type DecodedCall,
} from "../src/index.js";

const ME = "5Me";
const G = "0xd4f9";
const ctx = (over: Partial<AnalysisContext> = {}): AnalysisContext => ({
  signer: ME,
  chain: { genesisHash: G, specName: "portaldot-v3", specVersion: 3002 },
  expected: { genesisHash: G, specName: "portaldot-v3", specVersion: 3002 },
  balances: { native: 10n ** 16n, "asset:7": 1000n },
  fee: { estimate: 10n ** 12n, limit: 10n ** 13n },
  nowSeconds: 1000,
  allow: {},
  ...over,
});
const swap = (min: string, to = ME): DecodedCall => ({
  pallet: "AssetConversion",
  method: "swap_exact_tokens_for_tokens",
  args: {
    path: [{ Native: null }, { WithId: 7 }],
    amount_in: "1000",
    amount_out_min: min,
    send_to: to,
    keep_alive: true,
  },
});
const codes = (a: ReturnType<typeof analyzeTransaction>) => a.findings.map((f) => f.code);

describe("analyzeTransaction", () => {
  it("allows a bounded swap to self and explains its effects", () => {
    const a = analyzeTransaction(
      [swap("95")],
      ctx({ quote: { observedAt: 990, maxAgeSeconds: 60 } }),
    );
    expect(a.decision).toBe("allow");
    expect(a.effects[0]).toMatchObject({
      purpose: "Swap native for asset:7",
      spends: [{ asset: "native", amount: 1000n }],
      minReceives: [{ asset: "asset:7", amount: 95n }],
    });
    expect(a.disclaimer).toMatch(/does not guarantee safety/);
  });

  it("blocks wrong chain, runtime mismatch, zero minimum, stale quote and foreign recipients", () => {
    const a = analyzeTransaction(
      [swap("0", "5Attacker")],
      ctx({
        chain: { genesisHash: "0xother", specName: "portaldot-v3", specVersion: 3003 },
        quote: { observedAt: 800, maxAgeSeconds: 60 },
      }),
    );
    expect(a.decision).toBe("block");
    expect(codes(a).sort()).toEqual([
      "NO_MINIMUM_RECEIVED",
      "RUNTIME_MISMATCH",
      "STALE_QUOTE",
      "UNAUTHORIZED_RECIPIENT",
      "WRONG_CHAIN",
    ]);
  });

  it("blocks unlimited approvals unless opted in, and warns on unknown delegates", () => {
    const approve = (amount: string): DecodedCall => ({
      pallet: "Assets",
      method: "approve_transfer",
      args: { id: 7, delegate: { Id: "5Spender" }, amount },
    });
    const max = (2n ** 128n - 1n).toString();
    expect(codes(analyzeTransaction([approve(max)], ctx()))).toEqual([
      "UNLIMITED_APPROVAL",
      "UNKNOWN_DELEGATE",
    ]);
    expect(analyzeTransaction([approve(max)], ctx()).decision).toBe("block");
    expect(analyzeTransaction([approve(max)], ctx({ allowUnlimitedApproval: true })).decision).toBe(
      "warn",
    );
    const ok = analyzeTransaction([approve("10")], ctx({ allow: { delegates: ["5Spender"] } }));
    expect(ok.decision).toBe("allow");
    expect(ok.effects[0].approvals).toEqual([
      { asset: "asset:7", delegate: "5Spender", amount: 10n },
    ]);
  });

  it("sums spends across batches, checks balances incl. fees, limits and fee changes", () => {
    const t = (v: string): DecodedCall => ({
      pallet: "Balances",
      method: "transfer_keep_alive",
      args: { dest: "5Friend", value: v },
    });
    const a = analyzeTransaction(
      [
        {
          pallet: "Utility",
          method: "batch_all",
          args: { calls: [t("6000000000000000"), t("4000000000000000")] },
        },
      ],
      ctx({
        allow: { recipients: ["5Friend"] },
        spendLimits: { native: 5n * 10n ** 15n },
        fee: { estimate: 3n * 10n ** 12n, limit: 2n * 10n ** 12n, previousEstimate: 10n ** 12n },
      }),
    );
    expect(a.totals.spends.native).toBe(10n ** 16n);
    expect(codes(a).sort()).toEqual([
      "FEE_ABOVE_LIMIT",
      "FEE_SPIKE",
      "INSUFFICIENT_BALANCE",
      "SPEND_ABOVE_LIMIT",
    ]);
  });

  it("refuses calls it cannot explain, malformed args and deep nesting", () => {
    const deep: DecodedCall = {
      pallet: "Utility",
      method: "batch",
      args: {
        calls: [
          {
            pallet: "Utility",
            method: "batch",
            args: { calls: [{ pallet: "Utility", method: "batch", args: { calls: [] } }] },
          },
        ],
      },
    };
    const a = analyzeTransaction(
      [
        { pallet: "Sudo", method: "sudo", args: {} },
        { pallet: "Assets", method: "transfer", args: { id: 7, target: ME, amount: "1.5" } },
        deep,
      ],
      ctx(),
    );
    expect(codes(a)).toEqual(["UNSUPPORTED_CALL", "UNSUPPORTED_CALL", "NESTING_TOO_DEEP"]);
  });

  it("flags unknown contracts and explains liquidity calls", () => {
    const a = analyzeTransaction(
      [
        { pallet: "Revive", method: "call", args: { dest: "0xABC", value: "0", data: "0x" } },
        {
          pallet: "AssetConversion",
          method: "add_liquidity",
          args: {
            asset1: "Native",
            asset2: { WithId: 7 },
            amount1_desired: "100",
            amount2_desired: "10",
            amount1_min: "99",
            amount2_min: "9",
            mint_to: ME,
          },
        },
        {
          pallet: "AssetConversion",
          method: "remove_liquidity",
          args: {
            asset1: "Native",
            asset2: { WithId: 7 },
            lp_token_burn: "5",
            amount1_min_receive: "1",
            amount2_min_receive: "1",
            withdraw_to: ME,
          },
        },
      ],
      ctx(),
    );
    expect(codes(a)).toEqual(["UNKNOWN_CONTRACT"]);
    expect(a.decision).toBe("warn");
    expect(a.totals.spends).toEqual({ native: 100n, "asset:7": 10n });
  });
});

describe("evaluatePositions", () => {
  const W = 10n ** 18n;
  it("raises liquidation, depeg, stale oracle, liquidity, range and pause events", () => {
    const ev = evaluatePositions(
      {
        userId: "u",
        observedAt: 5000,
        loans: [
          { id: "a", healthFactorWad: (105n * W) / 100n },
          { id: "b", healthFactorWad: (125n * W) / 100n },
          { id: "c", healthFactorWad: 2n * W },
        ],
        stablecoins: [
          { assetId: "usdx", priceWad: (97n * W) / 100n },
          { assetId: "usdy", priceWad: W },
        ],
        oracles: [{ feedId: "eth", updatedAt: 1000, maxAgeSeconds: 600 }],
        pools: [{ id: "p", liquidityWad: 60n * W }],
        ranges: [{ positionId: "r", lowerWad: W, upperWad: 2n * W, currentWad: 3n * W }],
        protocols: [{ id: "dex", paused: true }],
      },
      { userId: "u", observedAt: 4000, pools: [{ id: "p", liquidityWad: 100n * W }] },
    );
    expect(ev.map((e) => `${e.type}:${e.subject}:${e.severity}`)).toEqual([
      "liquidation-risk:a:critical",
      "liquidation-risk:b:warning",
      "depeg:usdx:warning",
      "outage:eth:warning",
      "outage:p:warning",
      "strategy:r:warning",
      "security:dex:critical",
    ]);
    expect(ev[0].detail).toContain("1.0500");
    expect(ev[2].value).toBe(300);
  });
  it("is quiet when everything is within thresholds", () => {
    expect(
      evaluatePositions(
        { userId: "u", observedAt: 1, loans: [{ id: "a", healthFactorWad: 3n * W }] },
        undefined,
      ),
    ).toEqual([]);
  });
});
