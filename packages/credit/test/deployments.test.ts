import { describe, expect, it } from "vitest";
import { keccak256 } from "viem";
import { CREDIT_BUILD } from "../src/artifacts.js";
import { CREDIT_DEPLOYMENTS, creditDeploymentFor } from "../src/deployments.js";

describe("credit deployments", () => {
  it("every recorded deployment runs exactly the committed build", () => {
    expect(CREDIT_DEPLOYMENTS.length).toBeGreaterThan(0);
    for (const d of CREDIT_DEPLOYMENTS)
      expect(d.runtimeCodeHash).toBe(keccak256(CREDIT_BUILD.SeamP2PCredit.runtime));
  });
  it("only testnet deployments, and lookups fail closed", () => {
    expect(CREDIT_DEPLOYMENTS.every((d) => d.state === "TESTNET_VERIFIED")).toBe(true);
    expect(creditDeploymentFor(420420777)?.credit).toBe(
      "0x635c63e571ed25dd498582cf3a7b6e6214616764",
    );
    expect(creditDeploymentFor(1)).toBeUndefined();
  });
});
