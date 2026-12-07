/**
 * The three Portaldot execution routes SEAM keeps separate (§37.1). Each has its own address type, amount unit,
 * encoder, fee model and receipt verifier. No cross-VM call or atomicity is implied by shared runtime membership:
 * a route is usable only with live evidence, and a cross-route workflow is sequential with recovery.
 */
export type ExecutionEnv = "native" | "kvm" | "kasm";
export type RouteStatus = "verified" | "not-verified" | "blocked";

export interface RouteDescriptor {
  env: ExecutionEnv;
  adapter: "createPortaldotAdapter" | "KvmAdapter" | "KasmAdapter";
  address: string;
  amountUnit: string;
  encoder: string;
  feeModel: string;
  receiptVerifier: string;
  finality: string;
}

export const ROUTES: Record<ExecutionEnv, RouteDescriptor> = {
  native: {
    env: "native",
    adapter: "createPortaldotAdapter",
    address: "SS58 / AccountId32 (sr25519, ed25519)",
    amountUnit: "planck (live system_properties.tokenDecimals; 14 on V3)",
    encoder: "SCALE extrinsic (signPayload)",
    feeModel: "TransactionPayment partial fee (+ deposits held by the called pallet)",
    receiptVerifier:
      "finalized System.Events filtered by extrinsic index (ExtrinsicSuccess/Failed + pallet events)",
    finality: "GRANDPA finalized head",
  },
  kvm: {
    env: "kvm",
    adapter: "KvmAdapter",
    address: "H160 (mapped native account or 0xEE-padded fallback AccountId32)",
    amountUnit:
      "wei (18 decimals; 1 planck = NativeToEthRatio wei, nonrepresentable amounts rejected)",
    encoder: "Ethereum ABI, type-0 legacy tx (type-2 accepted)",
    feeModel: "gas x gasPrice (revive folds ref_time, proof_size and storage deposit into gas)",
    receiptVerifier: "finalized eth receipt + ABI logs + financial postcondition (judgeSettlement)",
    finality: "eth 'finalized' tag == GRANDPA finalized head (verified)",
  },
  kasm: {
    env: "kasm",
    adapter: "KasmAdapter",
    address: "SS58 / AccountId32 contract account",
    amountUnit: "planck",
    encoder: "ink! 5 selector (blake2_256[0..4]) ++ SCALE args",
    feeModel: "Weight (ref_time, proof_size) fee + separate code/instance storage deposit",
    receiptVerifier:
      "finalized System.Events: Contracts.ContractEmitted (ink! v5 signature topics), ExtrinsicFailed",
    finality: "GRANDPA finalized head",
  },
};

/** Refuses a route unless the caller holds evidence that it is verified on the target network (fail-closed). */
export function requireRoute(
  env: ExecutionEnv,
  status: Partial<Record<ExecutionEnv, RouteStatus>>,
): RouteDescriptor {
  const s = status[env] ?? "not-verified";
  if (s !== "verified")
    throw new Error(`execution route '${env}' is ${s} on this network; refusing`);
  return ROUTES[env];
}
