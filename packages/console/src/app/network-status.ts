import { httpTransport } from "../lib/http-transport";
import { V3_HTTPS_RPC } from "../lib/v3facts";
const header = httpTransport(V3_HTTPS_RPC, undefined, 8000);
/** Latest native block number (cheap header read) for the network status pill. */
export async function readBestBlock(): Promise<number> {
  const h = (await header("chain_getHeader", [])) as { number?: string } | null;
  if (!h?.number || !/^0x[0-9a-f]+$/i.test(h.number)) throw new Error("No header.");
  return Number.parseInt(h.number, 16);
}
