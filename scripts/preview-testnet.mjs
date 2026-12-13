// Local V3 pilot. Serve the production assets with a loopback-only, disposable API and no worker.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { preview } from "vite";

const root = fileURLToPath(new URL("../packages/console/", import.meta.url));
const apiEntry = fileURLToPath(new URL("../services/api/dist/main.js", import.meta.url));
await Promise.all([
  access(apiEntry),
  access(new URL("../packages/console/dist/app.html", import.meta.url)),
]);
const host = "127.0.0.1";
const port = 4173;
const apiPort = 8787;
const origin = "http://" + host + ":" + port;
const apiOrigin = "http://" + host + ":" + apiPort;

// Do not inherit local database settings, wallet data or provider credentials.
const child = spawn(process.execPath, [apiEntry], {
  env: {
    ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
    PORT: String(apiPort),
    SEAM_API_HOST: host,
    SEAM_API_DOMAIN: host + ":" + port,
    SEAM_API_ORIGIN: origin,
    SEAM_SESSION_SECRET: randomBytes(32).toString("hex"),
    SEAM_INSECURE_COOKIES: "1",
  },
  stdio: ["ignore", "pipe", "inherit"],
  windowsHide: true,
});
let site;
let stopping = false;
function stop() {
  stopping = true;
  if (!child.killed && child.exitCode === null) child.kill();
  if (site) void site.close();
}
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, stop);
child.once("exit", (code) => {
  if (!stopping) process.exitCode = code || 1;
  stop();
});
try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Local API startup timed out.")), 30_000);
    child.once("error", reject);
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("Local API stopped."));
    });
    child.stdout.on("data", (chunk) => {
      if (String(chunk).includes("SEAM API listening")) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  site = await preview({
    root,
    configFile: false,
    preview: { host, port, strictPort: true, proxy: { "/v1/": apiOrigin } },
  });
  if (stopping) stop();
  else console.log("SEAM · testnet only · " + origin + "/app.html?api=");
} catch (err) {
  stop();
  throw err;
}
