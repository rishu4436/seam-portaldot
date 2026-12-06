// Verified SEAM P2P credit deployments. An entry is added only with a finalized deployment transaction and an
// on-chain runtime-code check (evidence/testnet-v3/seam2/credit-*.json).
export interface CreditDeployment {
  network: string;
  chainId: number;
  credit: `0x${string}`;
  runtimeCodeHash: `0x${string}`;
  /** Assets-pallet ids verified for use with this deployment (test assets, no monetary value). */
  assets: { assetId: number; symbol: string; decimals: number; role: string }[];
  deployTx: `0x${string}`;
  deployBlock: number;
  evidence: string;
  state: "TESTNET_VERIFIED";
}

export const CREDIT_DEPLOYMENTS: readonly CreditDeployment[] = [
  {
    network: "Portaldot V3 testnet",
    chainId: 420420777,
    credit: "0x635c63e571ed25dd498582cf3a7b6e6214616764",
    runtimeCodeHash: "0xd78372fdb401c638e4ce39d9e22384067825ce76d6fdd2a66c594b76e0b6c1b4",
    assets: [
      { assetId: 806707, symbol: "806707", decimals: 0, role: "principal (SEAM test asset)" },
      { assetId: 806708, symbol: "806708", decimals: 0, role: "collateral (SEAM test asset)" },
    ],
    deployTx: "0xdd367dcae38346c6d020295da0693f3b91932c0d5b864dfd52c2fbc01eafe3f3",
    deployBlock: 782270,
    evidence: "evidence/testnet-v3/seam2/credit-deploy-1796583704.json",
    state: "TESTNET_VERIFIED",
  },
];

/** The verified deployment for a chain id, or undefined (callers fail closed). */
export function creditDeploymentFor(chainId: number): CreditDeployment | undefined {
  return CREDIT_DEPLOYMENTS.find((d) => d.chainId === chainId);
}
