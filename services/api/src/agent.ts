/** Agent route: a signed-in user's question, answered from that user's own data. The API never signs. */
import { z } from "zod";
import { decodeAddress, keccakAsHex } from "@polkadot/util-crypto";
import {
  SeamAgent,
  anthropic,
  gemini,
  providerPresets,
  type AgentData,
  type LlmProvider,
  type PortfolioSnapshot,
} from "@seam/agent";
import { HttpError } from "./http.js";

export interface AgentRouteOptions {
  /** Builds the data sources for one user (ss58 + revive h160). */
  dataFor: (u: { ss58: string; h160: `0x${string}` }) => AgentData;
  provider?: LlmProvider;
}

/** pallet-revive address of an sr25519/ed25519 account: last 20 bytes of keccak256(public key). */
export function reviveH160(ss58: string): `0x${string}` {
  const h = keccakAsHex(decodeAddress(ss58));
  return `0x${h.slice(26)}` as `0x${string}`;
}

const askSchema = z
  .object({
    question: z.string().min(2).max(1000),
    // bounded-automation is not offered over HTTP: a chat answer never runs anything on its own.
    mode: z.enum(["read-only", "planning", "explicit-approval"]).default("read-only"),
  })
  .strict();

export async function agentAsk(o: AgentRouteOptions, user: string, body: unknown, nowSec: number) {
  const b = askSchema.parse(body);
  let h160: `0x${string}`;
  try {
    h160 = reviveH160(user);
  } catch {
    throw new HttpError(400, "The signed-in account has no Revive address.", "bad-address");
  }
  const agent = new SeamAgent({
    data: o.dataFor({ ss58: user, h160 }),
    mode: b.mode,
    provider: o.provider,
    now: () => nowSec,
  });
  const answer = await agent.ask(b.question);
  return {
    answer,
    audit: agent.audit.at(-1),
    label: "testnet; figures computed by SEAM, not by a model",
  };
}

/** V3 portfolio reader output -> agent snapshot (values in WAD tPOT; symbols only from a trusted map). */
export function portfolioSnapshotFromV3(
  p: {
    holdings: {
      id?: string;
      kind?: string;
      assetId: string;
      amount: bigint;
      decimals: number;
      price: { priceWad: bigint } | null;
    }[];
    priceSource: string;
  },
  symbols: Record<string, string>,
  asOf: number,
): PortfolioSnapshot {
  return {
    valueUnit: "tPOT",
    valueDecimals: 18,
    asOf,
    source: p.priceSource,
    holdings: p.holdings.map((h) => {
      const id = h.assetId.split(":").at(-1) ?? h.assetId;
      const native = /native/.test(h.assetId);
      const base = native ? "tPOT" : (symbols[id] ?? `ASSET${id}`);
      // Distinguish reserved native balance (storage deposits) and LP legs from free balances.
      const tag = h.id === "native:reserved" ? " reserved" : h.kind === "lp" ? " in LP" : "";
      return {
        asset: h.id ?? h.assetId,
        symbol: base + tag,
        decimals: h.decimals,
        amount: h.amount,
        value: h.price ? (h.amount * h.price.priceWad) / 10n ** BigInt(h.decimals) : null,
        change24hBps: null,
      };
    }),
  };
}

/** Optional provider from server configuration; absent means the deterministic router only. */
export function providerFromEnv(env: Record<string, string | undefined>): LlmProvider | undefined {
  const kind = env.SEAM_AGENT_PROVIDER;
  const key = env.SEAM_AGENT_API_KEY;
  const model = env.SEAM_AGENT_MODEL;
  if (!kind) return undefined;
  if (kind === "local") return providerPresets.local(env.SEAM_AGENT_BASE_URL, model);
  if (!key) throw new Error(`SEAM_AGENT_PROVIDER=${kind} needs SEAM_AGENT_API_KEY`);
  if (kind === "openai") return providerPresets.openai(key, model);
  if (kind === "grok") return providerPresets.grok(key, model);
  if (kind === "anthropic")
    return anthropic({ apiKey: key, model: model ?? "claude-3-5-haiku-latest" });
  if (kind === "gemini") return gemini({ apiKey: key, model: model ?? "gemini-2.0-flash" });
  throw new Error(`unknown SEAM_AGENT_PROVIDER ${kind}`);
}
