export const USDT = "eip155:420420777/erc20:0x00000000000000000000000000000000000000a1";
export const WPOT = "eip155:420420777/erc20:0x00000000000000000000000000000000000000b2";
export const NOW = 1_800_000_000;

export function accumulateIntent(over: Record<string, unknown> = {}) {
  return {
    version: "seam.intent/v1",
    owner: {
      account: "5ExjaoAwuDG42GbnX6GQBdhNugSv59nXj2HKiUXoS7qkhFV1",
      network: "portaldot-v3-testnet",
    },
    strategyId: "dca-wpot",
    network: "eip155:420420777",
    allowedAssets: [USDT, WPOT],
    allowedProtocols: ["portalswap"],
    objective: { kind: "accumulate", buyAsset: WPOT, payAsset: USDT, amountPerExecution: "100" },
    initialCapital: "1000",
    capitalAsset: USDT,
    limits: {
      maxSpendTotal: "500",
      maxSpendPerExecution: "100",
      maxExecutionsPerDay: 2,
      maxSlippageBps: 100,
      maxFeeBps: 50,
      cooldownSeconds: 3600,
    },
    conditions: [],
    schedule: { everySeconds: 86_400 },
    authorization: "explicit-approval",
    createdAt: NOW - 10,
    expiresAt: NOW + 30 * 86_400,
    revoked: false,
    dependsOn: [],
    expectedOutcome: "Buy WPOT with up to 500 USDT over time",
    ...over,
  };
}
