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

export const CREDIT_DEPLOYMENTS: readonly CreditDeployment[] = [];
