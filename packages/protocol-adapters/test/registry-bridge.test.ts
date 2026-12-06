import { describe, expect, it } from "vitest";
import {
  AdapterRegistry,
  createTransfer,
  isTerminal,
  sweepDeadlines,
  transition,
  type RegistryEntry,
} from "../src/index.js";

const tx = (network: string) => ({
  kind: "tx" as const,
  ref: "0xabc",
  network,
  recordedAt: "2026-12-06",
});

function entry(over: Partial<RegistryEntry> = {}): RegistryEntry {
  return {
    adapterId: "dex",
    network: "polkadot:testnet",
    networkClass: "testnet",
    targets: ["pallet:AssetConversion"],
    capabilities: {
      getQuote: {
        state: "READ_ONLY_VERIFIED",
        evidence: [
          {
            kind: "read",
            ref: "evidence/x.json",
            network: "polkadot:testnet",
            recordedAt: "2026-12-06",
          },
        ],
      },
    },
    enabled: true,
    ...over,
  };
}

describe("AdapterRegistry", () => {
  it("requires evidence on the same network to promote a capability", () => {
    const r = new AdapterRegistry(() => "t");
    r.register(entry(), "bot");
    expect(() =>
      r.setCapability("dex", "polkadot:testnet", "buildTransaction", "TESTNET_VERIFIED", [], "bot"),
    ).toThrow(/needs tx evidence/);
    expect(() =>
      r.setCapability(
        "dex",
        "polkadot:testnet",
        "buildTransaction",
        "TESTNET_VERIFIED",
        [tx("eip155:1")],
        "bot",
      ),
    ).toThrow(/needs tx/);
    r.setCapability(
      "dex",
      "polkadot:testnet",
      "buildTransaction",
      "TESTNET_VERIFIED",
      [tx("polkadot:testnet")],
      "bot",
    );
    expect(r.state("dex", "polkadot:testnet", "buildTransaction")).toBe("TESTNET_VERIFIED");
    expect(() =>
      r.setCapability(
        "dex",
        "polkadot:testnet",
        "buildTransaction",
        "MAINNET_EXECUTION_VERIFIED",
        [tx("polkadot:testnet")],
        "bot",
      ),
    ).toThrow(/only valid for a mainnet/);
    expect(() => r.register(entry(), "bot")).toThrow(/already registered/);
    expect(() =>
      r.register(
        entry({
          adapterId: "x",
          capabilities: { getQuote: { state: "READ_ONLY_VERIFIED", evidence: [] } },
        }),
        "bot",
      ),
    ).toThrow(/evidence/);
  });

  it("gates execution by mode, state, kill switch and owner authorization", () => {
    const r = new AdapterRegistry(() => "t");
    r.register(entry(), "bot");
    expect(r.canUse("dex", "polkadot:testnet", "getQuote", "demo").allowed).toBe(true);
    expect(r.canUse("dex", "polkadot:testnet", "buildTransaction", "testnet")).toEqual({
      allowed: false,
      reason: "capability is UNKNOWN",
    });
    r.setCapability(
      "dex",
      "polkadot:testnet",
      "buildTransaction",
      "TESTNET_VERIFIED",
      [tx("polkadot:testnet")],
      "bot",
    );
    expect(r.canUse("dex", "polkadot:testnet", "buildTransaction", "testnet").allowed).toBe(true);
    expect(r.canUse("dex", "polkadot:testnet", "buildTransaction", "demo").reason).toBe(
      "demo mode never signs",
    );
    expect(r.canUse("dex", "polkadot:testnet", "buildTransaction", "mainnet").reason).toBe(
      "not a mainnet network",
    );
    r.killSwitch(true, "ops", "incident");
    expect(r.canUse("dex", "polkadot:testnet", "buildTransaction", "testnet").reason).toBe(
      "kill switch engaged",
    );
    expect(r.canUse("dex", "polkadot:testnet", "getQuote", "testnet").allowed).toBe(true); // reads stay up
    r.killSwitch(false, "ops", "resolved");
    r.setEnabled("dex", "polkadot:testnet", false, "ops", "adapter circuit breaker");
    expect(r.canUse("dex", "polkadot:testnet", "getQuote", "testnet").reason).toBe(
      "adapter disabled",
    );

    const m = new AdapterRegistry(() => "t");
    m.register(
      entry({ network: "polkadot:main", networkClass: "mainnet", capabilities: {} }),
      "bot",
    );
    m.setCapability(
      "dex",
      "polkadot:main",
      "buildTransaction",
      "MAINNET_EXECUTION_VERIFIED",
      [tx("polkadot:main")],
      "owner",
    );
    expect(m.canUse("dex", "polkadot:main", "buildTransaction", "mainnet").reason).toMatch(
      /owner authorization/,
    );
    expect(
      m.canUse("dex", "polkadot:main", "buildTransaction", "mainnet", { mainnetAuthorized: true })
        .allowed,
    ).toBe(true);
    expect(m.canUse("dex", "polkadot:main", "buildTransaction", "testnet").reason).toMatch(
      /cannot target mainnet/,
    );
  });

  it("keeps a tamper-evident audit history", () => {
    const r = new AdapterRegistry(() => "t");
    r.register(entry(), "bot");
    r.setCapability("dex", "polkadot:testnet", "getQuote", "DISABLED", [], "ops");
    expect(r.history().map((e) => e.action)).toEqual(["register", "demote"]);
    expect(r.verifyHistory()).toBe(-1);
    (r.history()[0] as { detail: string }).detail = "forged";
    expect(r.verifyHistory()).toBe(0);
    expect(r.isTargetAllowed("dex", "polkadot:testnet", "pallet:AssetConversion")).toBe(true);
    expect(r.isTargetAllowed("dex", "polkadot:testnet", "0xevil")).toBe(false);
  });
});

describe("bridge state machine", () => {
  const base = {
    id: "b1",
    route: "test",
    sourceNetwork: "a",
    destinationNetwork: "b",
    asset: "x",
    amount: "100",
    minDestinationAmount: "95",
    recipient: "r",
  };
  const walk = () => {
    let t = createTransfer(base, 0);
    t = transition(t, { to: "SOURCE_AUTHORIZED", now: 1 });
    t = transition(t, { to: "SOURCE_SUBMITTED", now: 2, sourceTxHash: "0xs" });
    t = transition(t, { to: "SOURCE_FINALIZED", now: 3 });
    t = transition(t, { to: "RELAY_PENDING", now: 4, stageDeadline: 100 });
    return t;
  };
  it("completes only after destination finality with at least the minimum amount", () => {
    let t = walk();
    expect(() => transition(t, { to: "COMPLETED", now: 5 })).toThrow(/illegal/);
    t = transition(t, { to: "DESTINATION_PENDING", now: 5, destinationTxHash: "0xd" });
    expect(() => transition(t, { to: "DESTINATION_FINALIZED", now: 6 })).toThrow(/received amount/);
    const low = transition(t, { to: "DESTINATION_FINALIZED", now: 6, receivedAmount: "90" });
    expect(() => transition(low, { to: "COMPLETED", now: 7 })).toThrow(
      /below the guaranteed minimum/,
    );
    t = transition(t, { to: "DESTINATION_FINALIZED", now: 6, receivedAmount: "96" });
    t = transition(t, { to: "COMPLETED", now: 7 });
    expect(isTerminal(t.state)).toBe(true);
    expect(t.history.map((h) => h.state)).toHaveLength(8);
  });
  it("never fails a finalized source silently and sweeps overdue transfers to recovery", () => {
    const t = walk();
    expect(() => transition(t, { to: "FAILED", now: 5 })).toThrow(/illegal/);
    let s = createTransfer(base, 0);
    s = transition(s, { to: "SOURCE_AUTHORIZED", now: 1 });
    s = transition(s, { to: "SOURCE_SUBMITTED", now: 2, sourceTxHash: "0xs" });
    expect(() => transition(s, { to: "FAILED", now: 3 })).toThrow(/source reverted/);
    expect(
      transition(s, { to: "FAILED", now: 3, note: "source-reverted: ExtrinsicFailed" }).state,
    ).toBe("FAILED");
    const [swept] = sweepDeadlines([t], 101);
    expect(swept.state).toBe("RECOVERY_REQUIRED");
    expect(sweepDeadlines([t], 50)[0].state).toBe("RELAY_PENDING");
  });
  it("validates creation", () => {
    expect(() => createTransfer({ ...base, minDestinationAmount: "101" }, 0)).toThrow();
    expect(() => createTransfer({ ...base, destinationNetwork: "a" }, 0)).toThrow();
    expect(() => createTransfer({ ...base, amount: "1.5" }, 0)).toThrow();
  });
});
