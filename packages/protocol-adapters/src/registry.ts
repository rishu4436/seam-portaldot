/**
 * Allow-listed adapter registry with evidence-gated capability promotion, mode-aware execution
 * gates (demo / testnet / mainnet) and an append-only, hash-chained audit history.
 */
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import { CAPABILITY_STATES, type Capability, type CapabilityState } from "./types.js";

export type ExecutionMode = "demo" | "testnet" | "mainnet";

export interface Evidence {
  kind: "tx" | "read" | "doc" | "audit" | "test";
  /** Transaction hash, document path, or test command. */
  ref: string;
  network: string;
  recordedAt: string;
}

export interface CapabilityRecord {
  state: CapabilityState;
  evidence: Evidence[];
}

export interface RegistryEntry {
  adapterId: string;
  network: string;
  /** Network class determines which execution modes are possible at all. */
  networkClass: "local" | "testnet" | "mainnet";
  targets: string[];
  capabilities: Partial<Record<Capability, CapabilityRecord>>;
  enabled: boolean;
}

export interface AuditEvent {
  seq: number;
  at: string;
  actor: string;
  action: "register" | "promote" | "demote" | "disable" | "enable" | "kill-switch";
  adapterId: string;
  detail: string;
  prevHash: string;
  hash: string;
}

const RANK: Record<CapabilityState, number> = {
  UNKNOWN: 0,
  RESEARCHING: 1,
  DOCUMENTED: 2,
  READ_ONLY_VERIFIED: 3,
  TESTNET_VERIFIED: 4,
  MAINNET_READ_VERIFIED: 5,
  MAINNET_EXECUTION_VERIFIED: 6,
  DISABLED: -1,
  BLOCKED: -2,
};

const EXECUTION_CAPS: Capability[] = ["buildTransaction"];

export class RegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegistryError";
  }
}

function requiredEvidence(state: CapabilityState): Evidence["kind"][] | null {
  switch (state) {
    case "READ_ONLY_VERIFIED":
    case "MAINNET_READ_VERIFIED":
      return ["read", "tx", "test"];
    case "TESTNET_VERIFIED":
      return ["tx"];
    case "MAINNET_EXECUTION_VERIFIED":
      return ["tx"];
    default:
      return null;
  }
}

export class AdapterRegistry {
  private entries = new Map<string, RegistryEntry>();
  private log: AuditEvent[] = [];
  private killed = false;

  constructor(private readonly clock: () => string = () => new Date().toISOString()) {}

  private audit(actor: string, action: AuditEvent["action"], adapterId: string, detail: string) {
    const prevHash = this.log.length ? this.log[this.log.length - 1].hash : "0x" + "0".repeat(64);
    const seq = this.log.length;
    const at = this.clock();
    const hash =
      "0x" +
      bytesToHex(
        sha256(utf8ToBytes(JSON.stringify([seq, at, actor, action, adapterId, detail, prevHash]))),
      );
    this.log.push({ seq, at, actor, action, adapterId, detail, prevHash, hash });
  }

  register(entry: RegistryEntry, actor: string): void {
    const key = `${entry.adapterId}@${entry.network}`;
    if (this.entries.has(key)) throw new RegistryError(`${key} is already registered`);
    for (const [cap, rec] of Object.entries(entry.capabilities)) {
      this.checkPromotion(entry, cap as Capability, rec!.state, rec!.evidence);
    }
    this.entries.set(key, structuredClone(entry));
    this.audit(
      actor,
      "register",
      key,
      JSON.stringify(
        Object.fromEntries(Object.entries(entry.capabilities).map(([k, v]) => [k, v!.state])),
      ),
    );
  }

  private checkPromotion(
    entry: RegistryEntry,
    cap: Capability,
    state: CapabilityState,
    evidence: Evidence[],
  ) {
    if (!CAPABILITY_STATES.includes(state)) throw new RegistryError(`unknown state ${state}`);
    const need = requiredEvidence(state);
    if (need) {
      const ok = evidence.some(
        (e) => need.includes(e.kind) && e.network === entry.network && e.ref.length > 0,
      );
      if (!ok)
        throw new RegistryError(
          `${cap} -> ${state} needs ${need.join("/")} evidence on ${entry.network}`,
        );
    }
    if (
      (state === "MAINNET_READ_VERIFIED" || state === "MAINNET_EXECUTION_VERIFIED") &&
      entry.networkClass !== "mainnet"
    ) {
      throw new RegistryError(`${state} is only valid for a mainnet network`);
    }
    if (state === "TESTNET_VERIFIED" && entry.networkClass === "mainnet") {
      throw new RegistryError("TESTNET_VERIFIED cannot be recorded for a mainnet network");
    }
  }

  setCapability(
    adapterId: string,
    network: string,
    cap: Capability,
    state: CapabilityState,
    evidence: Evidence[],
    actor: string,
  ): void {
    const entry = this.get(adapterId, network);
    if (!entry) throw new RegistryError(`${adapterId}@${network} is not registered`);
    this.checkPromotion(entry, cap, state, evidence);
    const prev = entry.capabilities[cap]?.state ?? "UNKNOWN";
    entry.capabilities[cap] = {
      state,
      evidence: [...(entry.capabilities[cap]?.evidence ?? []), ...evidence],
    };
    this.audit(
      actor,
      RANK[state] >= RANK[prev] ? "promote" : "demote",
      `${adapterId}@${network}`,
      `${cap}: ${prev} -> ${state}`,
    );
  }

  setEnabled(
    adapterId: string,
    network: string,
    enabled: boolean,
    actor: string,
    reason: string,
  ): void {
    const entry = this.get(adapterId, network);
    if (!entry) throw new RegistryError(`${adapterId}@${network} is not registered`);
    entry.enabled = enabled;
    this.audit(actor, enabled ? "enable" : "disable", `${adapterId}@${network}`, reason);
  }

  /** Operational kill switch for all automated execution. Reads stay available. */
  killSwitch(engaged: boolean, actor: string, reason: string): void {
    this.killed = engaged;
    this.audit(actor, "kill-switch", "*", `${engaged ? "engaged" : "released"}: ${reason}`);
  }

  /** True while the operational kill switch blocks all automated execution. */
  get killSwitchEngaged(): boolean {
    return this.killed;
  }

  get(adapterId: string, network: string): RegistryEntry | undefined {
    return this.entries.get(`${adapterId}@${network}`);
  }

  state(adapterId: string, network: string, cap: Capability): CapabilityState {
    return this.get(adapterId, network)?.capabilities[cap]?.state ?? "UNKNOWN";
  }

  isTargetAllowed(adapterId: string, network: string, target: string): boolean {
    return this.get(adapterId, network)?.targets.includes(target) ?? false;
  }

  /**
   * Whether a capability may be used in a mode. Reads need READ_ONLY_VERIFIED or better.
   * Execution: demo never signs; testnet needs TESTNET_VERIFIED on a testnet; mainnet needs
   * MAINNET_EXECUTION_VERIFIED plus an explicit owner authorization and is off by default.
   */
  canUse(
    adapterId: string,
    network: string,
    cap: Capability,
    mode: ExecutionMode,
    opts: { mainnetAuthorized?: boolean } = {},
  ): { allowed: boolean; reason: string } {
    const entry = this.get(adapterId, network);
    if (!entry) return { allowed: false, reason: "adapter not registered" };
    if (!entry.enabled) return { allowed: false, reason: "adapter disabled" };
    const state = this.state(adapterId, network, cap);
    if (state === "DISABLED" || state === "BLOCKED")
      return { allowed: false, reason: `capability ${state}` };
    const executing = EXECUTION_CAPS.includes(cap);
    if (!executing) {
      return RANK[state] >= RANK.READ_ONLY_VERIFIED
        ? { allowed: true, reason: state }
        : { allowed: false, reason: `capability is ${state}` };
    }
    if (this.killed) return { allowed: false, reason: "kill switch engaged" };
    if (mode === "demo") return { allowed: false, reason: "demo mode never signs" };
    if (mode === "testnet") {
      if (entry.networkClass === "mainnet")
        return { allowed: false, reason: "testnet mode cannot target mainnet" };
      return RANK[state] >= RANK.TESTNET_VERIFIED
        ? { allowed: true, reason: state }
        : { allowed: false, reason: `capability is ${state}` };
    }
    if (entry.networkClass !== "mainnet")
      return { allowed: false, reason: "not a mainnet network" };
    if (state !== "MAINNET_EXECUTION_VERIFIED")
      return { allowed: false, reason: `capability is ${state}` };
    if (!opts.mainnetAuthorized)
      return { allowed: false, reason: "mainnet execution requires owner authorization" };
    return { allowed: true, reason: state };
  }

  history(): readonly AuditEvent[] {
    return this.log;
  }

  /** Recompute the hash chain; returns the first broken sequence number or -1. */
  verifyHistory(): number {
    let prev = "0x" + "0".repeat(64);
    for (const e of this.log) {
      const h =
        "0x" +
        bytesToHex(
          sha256(
            utf8ToBytes(
              JSON.stringify([e.seq, e.at, e.actor, e.action, e.adapterId, e.detail, prev]),
            ),
          ),
        );
      if (e.prevHash !== prev || e.hash !== h) return e.seq;
      prev = e.hash;
    }
    return -1;
  }
}
