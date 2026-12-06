/** Entry point: configuration from environment only. */
import { AssetRegistry, providersFromEnv, type FetchLike } from "@seam/market-data";
import { createJsonRpcTransport } from "@seam/chain";
import { readV3Portfolio } from "@seam/protocol-adapters";
import { createPublicClient, http } from "viem";
import { CreditReader, creditDeploymentFor } from "@seam/credit";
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
const { server } = createApi({
  domain: env.SEAM_API_DOMAIN!,
  origin: env.SEAM_API_ORIGIN!,
  chainId: env.SEAM_CHAIN_ID ?? "polkadot:d4f9acbcf7f52388d8b095abe3c198d1",
  sessionSecret: env.SEAM_SESSION_SECRET!,
  providers,
  missingProviderKeys: missingKeys,
  secureCookies: env.SEAM_INSECURE_COOKIES !== "1",
  credit: creditReader && {
    chainId: creditChainId,
    loan: (id) => creditReader.loan(id, nowSec()),
    loansOf: (a) => creditReader.loansOf(a, nowSec(), 200n),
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
