// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, clearPortfolio, session } from "../api";

const response = (address = "alice", incomplete: string[] = []) =>
  Response.json({
    portfolio: { address, incomplete, holdings: [], lpPositions: [] },
    label: "testnet, read-only",
  });
const request = vi.fn<typeof fetch>();
beforeEach(() => {
  request.mockReset().mockImplementation(async () => response());
  vi.stubGlobal("fetch", request);
  session.set("one");
});
afterEach(() => {
  session.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("shares a pending scan even across the display TTL, then revalidates the slow result", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  let reply!: (r: Response) => void;
  request.mockImplementationOnce(
    () =>
      new Promise<Response>((r) => {
        reply = r;
      }),
  );
  const first = api.portfolio("alice");
  now.mockReturnValue(18_000);
  expect(api.portfolio("alice")).toBe(first);
  reply(response());
  await first;
  await api.portfolio("alice");
  expect(request).toHaveBeenCalledTimes(2);
});

it("limits reuse to the same account and session, and lets Refresh force a request", async () => {
  await api.portfolio("alice");
  await api.portfolio("alice");
  expect(request).toHaveBeenCalledTimes(1);
  clearPortfolio();
  await api.portfolio("alice");
  session.set("two");
  await api.portfolio("alice");
  request.mockResolvedValueOnce(response("bob"));
  await api.portfolio("bob");
  expect(request).toHaveBeenCalledTimes(4);
});

it("rejects a mismatched account and never reuses a failed or incomplete read", async () => {
  request
    .mockResolvedValueOnce(response("bob"))
    .mockResolvedValueOnce(response("alice", ["LP read failed"]))
    .mockRejectedValueOnce(new Error("Network offline"));
  await expect(api.portfolio("alice")).rejects.toMatchObject({ code: "bad-portfolio" });
  expect((await api.portfolio("alice")).portfolio.incomplete).toHaveLength(1);
  await expect(api.portfolio("alice")).rejects.toThrow("Network offline");
  await expect(api.portfolio("alice")).resolves.toMatchObject({ portfolio: { incomplete: [] } });
  expect(request).toHaveBeenCalledTimes(4);
});

it("late authorization failures cannot sign out a newly connected wallet", async () => {
  request.mockImplementation(async () => Response.json({}, { status: 401 }));
  const old = api.portfolio("alice");
  session.set("two");
  await expect(old).rejects.toMatchObject({ status: 401 });
  expect(session.get()).toBe("two");
  await expect(api.portfolio("bob")).rejects.toMatchObject({ status: 401 });
  expect(session.get()).toBeNull();
});
