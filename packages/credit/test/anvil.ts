import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { createPublicClient, http } from "viem";

const require = createRequire(import.meta.url);

function anvilBinary(): string {
  const arch = { x64: "amd64", arm64: "arm64" }[process.arch as "x64" | "arm64"];
  if (!arch) throw new Error("no pinned Anvil binary for this platform");
  const bin = require.resolve(
    `@foundry-rs/anvil-${process.platform}-${arch}/bin/anvil${process.platform === "win32" ? ".exe" : ""}`,
  );
  const v = spawnSync(bin, ["--version"], { encoding: "utf8" });
  if (v.status !== 0 || !/anvil Version: 1\.7\.1\b/.test(v.stdout))
    throw new Error("Expected the pinned Anvil 1.7.1 binary");
  return bin;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}

/** Loopback-only Anvil (chain 31337, automine). Public dev keys are never captured or printed. */
export async function startAnvil(): Promise<{ url: string; stop: () => void }> {
  const port = await freePort();
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("ANVIL_")),
  );
  const child: ChildProcess = spawn(
    anvilBinary(),
    ["--host", "127.0.0.1", "--port", String(port), "--chain-id", "31337", "--hardfork", "cancun"],
    { stdio: "ignore", env },
  );
  const url = `http://127.0.0.1:${port}/`;
  const rpc = createPublicClient({ transport: http(url, { retryCount: 0, timeout: 1000 }) });
  for (let i = 0; i < 150; i++) {
    try {
      if ((await rpc.getChainId()) === 31337) return { url, stop: () => child.kill() };
    } catch {
      /* starting */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  child.kill();
  throw new Error("Anvil did not start");
}
