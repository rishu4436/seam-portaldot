/** Agent route: a signed-in user's question, answered from that user's own data. The API never signs. */
import { z } from "zod";
import { decodeAddress, keccakAsHex } from "@polkadot/util-crypto";
import {
  AgentMemory,
  SeamAgent,
  anthropic,
  cryptoPanic,
  type NewsProvider,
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
  /** User-written preferences; the agent only reads them. */
  memory?: AgentMemory;
  /** News source; absent means the agent reports that it has none (fail closed). */
  news?: NewsProvider;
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
    data: {
      ...o.dataFor({ ss58: user, h160 }),
      ...(o.memory ? { preferences: () => o.memory!.get(user) } : {}),
      ...(o.news ? { news: o.news } : {}),
    },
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

const forgetSchema = z.object({ keys: z.array(z.string().max(40)).max(20).optional() }).strict();
/** Memory routes for the signed-in user only. Returns undefined when the path is not a memory route. */
export async function memoryRoute(
  o: AgentRouteOptions | undefined,
  method: string,
  path: string,
  user: () => string,
  body: () => Promise<unknown>,
): Promise<unknown | undefined> {
  if (path !== "/v1/agent/memory" && path !== "/v1/agent/memory/forget") return undefined;
  const u = user();
  if (!o?.memory)
    throw new HttpError(503, "Agent memory is not configured.", "memory-unconfigured");
  const shape = (preferences: unknown) => ({
    preferences,
    note: "Only you can write or delete these. The agent reads them; models never see them.",
  });
  if (method === "GET" && path === "/v1/agent/memory") return shape(await o.memory.get(u));
  try {
    if (method === "POST" && path === "/v1/agent/memory")
      return shape(await o.memory.set(u, await body()));
    if (method === "POST" && path === "/v1/agent/memory/forget") {
      const b = forgetSchema.parse(await body());
      return shape(await o.memory.forget(u, b.keys));
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(
      422,
      `Invalid preferences: ${e instanceof z.ZodError ? "check the keys and values" : (e as Error).message}`,
      "invalid",
    );
  }
  throw new HttpError(405, "Method not allowed.", "method");
}

/** News provider from server configuration. No key means no news source (fail closed). */
export function newsFromEnv(env: Record<string, string | undefined>): NewsProvider | undefined {
  const kind = env.SEAM_NEWS_PROVIDER;
  if (!kind) return undefined;
  if (kind !== "cryptopanic") throw new Error(`unknown SEAM_NEWS_PROVIDER ${kind}`);
  if (!env.SEAM_NEWS_API_KEY)
    throw new Error("SEAM_NEWS_PROVIDER=cryptopanic needs SEAM_NEWS_API_KEY");
  const plan = env.SEAM_NEWS_PLAN ?? "developer";
  if (plan !== "developer" && plan !== "growth" && plan !== "enterprise")
    throw new Error(`unknown SEAM_NEWS_PLAN ${plan}`);
  return cryptoPanic({ authToken: env.SEAM_NEWS_API_KEY, plan });
}
