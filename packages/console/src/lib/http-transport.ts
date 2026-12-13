export type RpcTransport = (method: string, params: unknown[]) => Promise<unknown>;
export class RpcError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}
export class TransportError extends Error {}

export function httpTransport(
  url: string,
  fetchImpl: typeof fetch = (...a) => fetch(...a),
  timeoutMs = 15000,
): RpcTransport {
  let id = 0;
  return async (method, params) => {
    const ctl = typeof AbortController !== "undefined" ? new AbortController() : undefined;
    const t = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : undefined;
    let body: { result?: unknown; error?: { code: number; message: string } };
    try {
      const r = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
        signal: ctl?.signal,
      });
      if (!r.ok) throw new TransportError(`HTTP ${r.status}`);
      body = await r.json();
    } catch (e) {
      throw e instanceof TransportError
        ? e
        : new TransportError(e instanceof Error ? e.message : String(e));
    } finally {
      if (t) clearTimeout(t);
    }
    if (body.error) throw new RpcError(body.error.code, body.error.message);
    return body.result;
  };
}
