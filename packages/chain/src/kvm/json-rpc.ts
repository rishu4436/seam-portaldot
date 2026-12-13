/** Minimal JSON-RPC client for the Portaldot KVM (`eth-rpc`) endpoint. HTTP polling only (no WebSocket, §37.3). */
export interface JsonRpc {
  request<T = unknown>(method: string, params?: unknown[]): Promise<T>;
}

export class RpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number | "transport",
    message: string,
    readonly data?: unknown,
  ) {
    super(`${method}: ${message}`);
    this.name = "RpcError";
  }
  /** Execution reverted (eth_call / eth_estimateGas): code 3 on Portaldot's eth-rpc, -32000 on some builds. */
  get isRevert(): boolean {
    return this.code === 3 || (this.code === -32000 && /revert/i.test(this.message));
  }
  get isMethodMissing(): boolean {
    return this.code === -32601;
  }
}

export function httpJsonRpc(
  url: string,
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): JsonRpc {
  const f = opts.fetchImpl ?? fetch;
  let id = 0;
  return {
    async request<T>(method: string, params: unknown[] = []): Promise<T> {
      let res: Response;
      try {
        res = await f(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
          signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
        });
      } catch (e) {
        throw new RpcError(method, "transport", String((e as Error)?.message ?? e));
      }
      const body = (await res.json().catch(() => null)) as {
        result?: T;
        error?: { code: number; message: string; data?: unknown };
      } | null;
      if (!body) throw new RpcError(method, "transport", `HTTP ${res.status}: not JSON`);
      if (body.error)
        throw new RpcError(method, body.error.code, body.error.message, body.error.data);
      return body.result as T;
    },
  };
}
