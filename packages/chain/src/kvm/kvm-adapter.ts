/**
 * KvmAdapter: SEAM's adapter for Portaldot KVM (pallet-revive behind `eth-rpc`). Separate from the native runtime
 * adapter (`createPortaldotAdapter`) and the KASM adapter: typed H160 addresses, wei amounts (18 decimals) converted
 * exactly from planck, gas x gasPrice fee model (which on revive folds weight AND storage deposit into one number),
 * legacy (type-0) fee fields bound into approval, and finality from the chain's finalized head.
 * Behaviour verified live: evidence/testnet-v3/kvm/kvm-probes-*.json.
 */
import { assertH160, type H160 } from "./account-mapping.js";
import { evmToNative, isRepresentableEvmAmount, type Denomination } from "./denomination.js";
import { RpcError, type JsonRpc } from "./json-rpc.js";
import { judgeSettlement, type SettlementRecord } from "./settlement.js";

export interface KvmTx {
  from: string;
  to?: string | null;
  data?: `0x${string}`;
  /** wei; must be a whole number of planck. */
  value?: bigint;
}

export interface KvmPreflight {
  ok: boolean;
  reasons: string[];
  chainId: number;
  simulation: { ok: boolean; returnData?: `0x${string}`; revertData?: unknown };
  gas?: bigint;
  gasPrice?: bigint;
  /** gas x gasPrice (wei). On revive this includes the storage deposit estimate; do not add the deposit again. */
  feeCeilingWei?: bigint;
  balanceWei?: bigint;
  /** Approval-bound fee fields. SEAM signs exactly these (type-0 legacy, gas never below the estimate). */
  feeFields?: { type: "legacy"; gas: bigint; gasPrice: bigint; chainId: number };
}

const hexBig = (h: string) => BigInt(h);
const toHex = (v: bigint) => `0x${v.toString(16)}`;

export class KvmAdapter {
  readonly env = "kvm" as const;
  readonly feeModel =
    "gas x gasPrice (revive folds ref_time, proof_size and storage deposit into gas)";
  constructor(
    private readonly rpc: JsonRpc,
    private readonly opts: { expectedChainId: number; denomination: Denomination },
  ) {}

  async chainId(): Promise<number> {
    return Number(hexBig(await this.rpc.request<string>("eth_chainId")));
  }

  async assertNetwork(): Promise<void> {
    const id = await this.chainId();
    if (id !== this.opts.expectedChainId)
      throw new Error(`KVM chain id ${id} != expected ${this.opts.expectedChainId}; refusing`);
  }

  /** Target-chain preflight: simulate, estimate, price, and check the sender can cover value + gas x gasPrice. */
  async preflight(tx: KvmTx): Promise<KvmPreflight> {
    const reasons: string[] = [];
    const chainId = await this.chainId();
    if (chainId !== this.opts.expectedChainId) reasons.push(`wrong chain ${chainId}`);
    const from = assertH160(tx.from);
    const value = tx.value ?? 0n;
    if (!isRepresentableEvmAmount(value, this.opts.denomination))
      reasons.push(
        `value ${value} wei is not a whole number of native units (ratio ${this.opts.denomination.ratio})`,
      );
    const call = {
      from,
      ...(tx.to ? { to: assertH160(tx.to) } : {}),
      data: tx.data ?? "0x",
      value: toHex(value),
    };
    const simulation: KvmPreflight["simulation"] = { ok: false };
    try {
      simulation.returnData = await this.rpc.request<`0x${string}`>("eth_call", [call, "latest"]);
      simulation.ok = true;
    } catch (e) {
      if (e instanceof RpcError && e.isRevert) {
        simulation.revertData = e.data;
        reasons.push(`simulation reverted: ${e.message}`);
      } else throw e;
    }
    if (!simulation.ok) return { ok: false, reasons, chainId, simulation };
    const [gasHex, priceHex, balHex] = await Promise.all([
      this.rpc.request<string>("eth_estimateGas", [call]),
      this.rpc.request<string>("eth_gasPrice"),
      this.rpc.request<string>("eth_getBalance", [from, "latest"]),
    ]);
    const gas = hexBig(gasHex),
      gasPrice = hexBig(priceHex),
      balanceWei = hexBig(balHex);
    const feeCeilingWei = gas * gasPrice;
    if (balanceWei < feeCeilingWei + value)
      reasons.push(
        `balance ${balanceWei} wei < value + gas x gasPrice ${feeCeilingWei + value} wei`,
      );
    return {
      ok: reasons.length === 0,
      reasons,
      chainId,
      simulation,
      gas,
      gasPrice,
      feeCeilingWei,
      balanceWei,
      feeFields: { type: "legacy", gas, gasPrice, chainId },
    };
  }

  /** Planck view of a wei fee ceiling (rounded UP: a fee is never understated). */
  feeCeilingPlanck(p: KvmPreflight): bigint | undefined {
    if (p.feeCeilingWei === undefined) return undefined;
    const r = this.opts.denomination.ratio;
    return (p.feeCeilingWei + r - 1n) / r;
  }

  /** Signed bytes must carry exactly the approved fee fields and chain id (checked by the caller after signing). */
  static feeFieldsMatch(
    approved: NonNullable<KvmPreflight["feeFields"]>,
    signed: { gas: bigint; gasPrice: bigint; chainId: number; type: string },
  ): boolean {
    return (
      signed.type === "legacy" &&
      signed.chainId === approved.chainId &&
      signed.gas === approved.gas &&
      signed.gasPrice === approved.gasPrice
    );
  }

  async finalizedHead(): Promise<bigint> {
    const b = await this.rpc.request<{ number: string } | null>("eth_getBlockByNumber", [
      "finalized",
      false,
    ]);
    if (!b) throw new Error("no finalized block");
    return hexBig(b.number);
  }

  /** Receipt + finality + optional financial postcondition -> SEAM settlement status. */
  async settle(
    txHash: `0x${string}`,
    postcondition?: () => Promise<{ ok: boolean; detail: string }>,
    previouslyIncluded = false,
  ): Promise<SettlementRecord> {
    const rc = await this.rpc.request<{
      status: string;
      blockNumber: string;
      blockHash: `0x${string}`;
    } | null>("eth_getTransactionReceipt", [txHash]);
    const finalizedHead = await this.finalizedHead();
    if (!rc) return judgeSettlement({ txHash, receipt: null, finalizedHead, previouslyIncluded });
    const receipt = {
      status: rc.status === "0x1" ? ("success" as const) : ("reverted" as const),
      blockNumber: hexBig(rc.blockNumber),
      blockHash: rc.blockHash,
    };
    const blk = await this.rpc.request<{ hash: `0x${string}` } | null>("eth_getBlockByNumber", [
      rc.blockNumber,
      false,
    ]);
    const final = receipt.blockNumber <= finalizedHead && receipt.status === "success";
    return judgeSettlement({
      txHash,
      receipt,
      canonicalHashAtBlock: blk?.hash ?? null,
      finalizedHead,
      postcondition: final && postcondition ? await postcondition() : undefined,
    });
  }

  /** wei -> planck for display/reconciliation; throws on dust. */
  toNative(wei: bigint): bigint {
    return evmToNative(wei, this.opts.denomination);
  }
}

export type { H160 };
