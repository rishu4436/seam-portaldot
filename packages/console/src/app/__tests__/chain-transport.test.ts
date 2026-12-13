import { afterEach, expect, it, vi } from "vitest";
import { v3Send } from "../chain";

// Resolve the real read allowlist before installing fake timers.
await import("@seam/chain/browser");

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each(["author_submitExtrinsic", "unknown_method"])(
  "never retries %s after a lost response",
  async (method) => {
    vi.useFakeTimers();
    const request = vi.fn().mockRejectedValue(new Error("Connection dropped"));
    vi.stubGlobal("fetch", request);
    const result = expect(v3Send()(method, [])).rejects.toThrow("Connection dropped");
    await vi.dynamicImportSettled();
    await vi.runAllTimersAsync();
    await result;
    expect(request).toHaveBeenCalledTimes(1);
  },
);

it("still retries an allowed read after a transport failure", async () => {
  vi.useFakeTimers();
  const request = vi
    .fn()
    .mockRejectedValueOnce(new Error("Connection dropped"))
    .mockResolvedValueOnce(Response.json({ result: "0x42" }));
  vi.stubGlobal("fetch", request);
  const result = v3Send()("chain_getFinalizedHead", []);
  await vi.dynamicImportSettled();
  await vi.runAllTimersAsync();
  expect(await result).toBe("0x42");
  expect(request).toHaveBeenCalledTimes(2);
});
