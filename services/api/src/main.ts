/** Entry point: configuration from environment only. */
import { AssetRegistry, providersFromEnv, type FetchLike } from "@seam/market-data";
import { createJsonRpcTransport } from "@seam/chain";
import { readV3Portfolio } from "@seam/protocol-adapters";
import { createPublicClient, http } from "viem";
import { CreditReader, assetPrecompileAddress, creditDeploymentFor } from "@seam/credit";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { StrategyMarketplace, type MarketplaceOptions } from "@seam/strategies";
import { AgentMemory, InMemoryMemoryStore } from "@seam/agent";
import { newsFromEnv, portfolioSnapshotFromV3, providerFromEnv } from "./agent.js";
import { createApi } from "./server.js";

const env = process.env;
const required = ["SEAM_SESSION_SECRET", "SEAM_API_ORIGIN", "SEAM_API_DOMAIN"];
const missing = required.filter((k) => !env[k]);
if (missing.length) {
  console.error(`Missing required configuration: ${missing.join(", ")}`);
  process.exit(2);
}
const registry = new AssetRegistry();
const { providers, missing: missingKeys } = providersFromEnv(
  env,
  registry,
  fetch as unknown as FetchLike,
);
const creditChainId = 420420777;
const creditDeployment = creditDeploymentFor(creditChainId);
const creditReader =
  env.SEAM_V3_CREDIT === "0" || !creditDeployment
    ? undefined
    : new CreditReader(
        createPublicClient({
          transport: http(env.SEAM_V3_EVM_RPC_URL ?? "https://test-evm-rpc-v3.portaldot.dev", {
            timeout: 20_000,
          }),
        }),
        creditDeployment.credit,
      );
const nowSec = () => BigInt(Math.floor(Date.now() / 1000));

const onShutdown: (() => void)[] = [];
// Strategy marketplace: in memory, optionally persisted to a JSON snapshot. Live records stay disabled until a
// receipt verifier is wired (fail closed); paper bars come only from the named worker feed.
const marketOptions: MarketplaceOptions = {
  validation: {
    supportedProtocols: ["portaldot-native-dex"],
    maxSpendCeiling: 10n ** 24n,
    minCooldownSeconds: 300,
  },
  moderators: (env.SEAM_MODERATORS ?? "").split(",").filter(Boolean),
  paperFeeds: ["seam-worker"],
};
const marketFile = env.SEAM_STRATEGIES_FILE;
const strategies =
  marketFile && existsSync(marketFile)
    ? StrategyMarketplace.restore(marketOptions, JSON.parse(readFileSync(marketFile, "utf8")))
    : new StrategyMarketplace(marketOptions);
if (marketFile) {
  let last = "";
  const persist = () => {
    const json = JSON.stringify(strategies.snapshot());
    if (json === last) return;
    writeFileSync(`${marketFile}.tmp`, json, { mode: 0o600 });
    renameSync(`${marketFile}.tmp`, marketFile);
    last = json;
  };
  setInterval(persist, 15_000).unref();
  onShutdown.push(persist);
}
// Agent memory: user-written preferences, in memory, optionally persisted to a JSON snapshot (mode 0600).
const memoryFile = env.SEAM_AGENT_MEMORY_FILE;
const memoryStore =
  memoryFile && existsSync(memoryFile)
    ? InMemoryMemoryStore.restore(JSON.parse(readFileSync(memoryFile, "utf8")))
    : new InMemoryMemoryStore();
const agentMemory = new AgentMemory(memoryStore);
if (memoryFile) {
  let last = "";
  const persist = () => {
    const json = JSON.stringify(memoryStore.snapshot());
    if (json === last) return;
    writeFileSync(`${memoryFile}.tmp`, json, { mode: 0o600 });
    renameSync(`${memoryFile}.tmp`, memoryFile);
    last = json;
  };
  setInterval(persist, 15_000).unref();
  onShutdown.push(persist);
}
process.on("SIGTERM", () => {
  for (const f of onShutdown) f();
  process.exit(0);
});
const newsProvider = newsFromEnv(env);
const assetSymbols: Record<string, string> = Object.fromEntries(
  (env.SEAM_ASSET_SYMBOLS ?? "8801000:DUCAT,806707:SEAMT,806708:SEAMC")
    .split(",")
    .map((x) => x.split(":") as [string, string])
    .filter(([id, sym]) => /^\d+$/.test(id) && /^[A-Za-z0-9._-]{1,16}$/.test(sym ?? "")),
);
const v3Rpc = () =>
  createJsonRpcTransport(env.SEAM_V3_RPC_URL ?? "https://test-node-v3.portaldot.dev", {
    timeoutMs: 20_000,
  });
const { server } = createApi({
  agent:
    env.SEAM_AGENT === "0"
      ? undefined
      : {
          provider: providerFromEnv(env),
          memory: agentMemory,
          ...(newsProvider ? { news: newsProvider } : {}),
          dataFor: ({ ss58, h160 }) => ({
            portfolio: async () =>
              portfolioSnapshotFromV3(
                await readV3Portfolio(v3Rpc(), ss58),
                assetSymbols,
                Math.floor(Date.now() / 1000),
              ),
            ...(creditReader && creditDeployment
              ? {
                  loans: () => creditReader.loansOf(h160, nowSec(), 200n),
                  creditMarket: () => creditReader.openLoans(nowSec(), 100n),
                  tokenBalance: (t: `0x${string}`) => creditReader.tokenBalance(t, h160),
                  credit: {
                    contract: creditDeployment.credit,
                    tokenSymbols: Object.fromEntries(
                      creditDeployment.assets.map((a) => [
                        assetPrecompileAddress(a.assetId).toLowerCase(),
                        assetSymbols[String(a.assetId)] ?? `ASSET${a.assetId}`,
                      ]),
                    ),
                    tokenDecimals: Object.fromEntries(
                      creditDeployment.assets.map((a) => [
                        assetPrecompileAddress(a.assetId).toLowerCase(),
                        a.decimals,
                      ]),
                    ),
                  },
                }
              : {}),
            account: { evmAddress: h160 },
            strategyValidation: marketOptions.validation,
          }),
        },
  domain: env.SEAM_API_DOMAIN!,
  origin: env.SEAM_API_ORIGIN!,
  chainId: env.SEAM_CHAIN_ID ?? "polkadot:d4f9acbcf7f52388d8b095abe3c198d1",
  sessionSecret: env.SEAM_SESSION_SECRET!,
  providers,
  missingProviderKeys: missingKeys,
  secureCookies: env.SEAM_INSECURE_COOKIES !== "1",
  strategies,
  credit: creditReader && {
    chainId: creditChainId,
    loan: (id) => creditReader.loan(id, nowSec()),
    loansOf: (a) => creditReader.loansOf(a, nowSec(), 200n),
    contract: creditReader.address,
    market: () => creditReader.openLoans(nowSec(), 100n),
    tokenBalance: (t, w) => creditReader.tokenBalance(t, w),
  },
  portfolio:
    env.SEAM_V3_PORTFOLIO === "0"
      ? undefined
      : (address) =>
          readV3Portfolio(
            createJsonRpcTransport(env.SEAM_V3_RPC_URL ?? "https://test-node-v3.portaldot.dev", {
              timeoutMs: 20_000,
            }),
            address,
          ),
});
const port = Number(env.PORT ?? 8787);
server.listen(port, () =>
  console.log(
    `SEAM API listening on :${port} (market data: ${providers.length ? "configured" : "missing " + missingKeys.join(", ")})`,
  ),
);
