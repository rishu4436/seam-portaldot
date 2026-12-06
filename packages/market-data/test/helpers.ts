import type { Clock, FetchLike } from "../src/index.js";

export function fakeClock(start = 1_800_000_000_000): Clock & { t: number; slept: number[] } {
  const c = {
    t: start,
    slept: [] as number[],
    now: () => c.t,
    sleep: async (ms: number) => {
      c.slept.push(ms);
      c.t += ms;
    },
  };
  return c;
}

export interface Call {
  url: string;
  headers: Record<string, string>;
}

export function scriptedFetch(
  responses: (() =>
    { status: number; body?: unknown } | Promise<{ status: number; body?: unknown }>)[],
) {
  const calls: Call[] = [];
  let i = 0;
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, headers: init?.headers ?? {} });
    const r = await responses[Math.min(i, responses.length - 1)]();
    i += 1;
    return { status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => r.body };
  };
  return { fetchImpl, calls };
}
