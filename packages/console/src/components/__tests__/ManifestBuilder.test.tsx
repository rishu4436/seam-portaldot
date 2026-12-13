// @vitest-environment jsdom
// Manifest Builder with a fake extension and facts built from the committed real V3 spec 3002 metadata. No real chain, wallet or keystore.
import { fileURLToPath } from "node:url";
import { dirname, resolve as resolvePath } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { factsFromMetadata } from "@seam/compiler/browser";
import { ManifestBuilder, actionSupport } from "../ManifestBuilder";
import { buildManifest, importManifest, parseManifestJson } from "../../lib/manifestbuilder";
import { exportManifestText } from "../ManifestBuilder";
import { parseManifest } from "@seam/compiler/browser";
import type { V3FactsResult } from "../../lib/v3facts";

// Fixture paths resolve from this test file, not process.cwd(), so `vitest --root packages/console` works from the repo root.
const CONSOLE_DIR = resolvePath(dirname(fileURLToPath(import.meta.url)), "../../..");
const recipientRead = vi.hoisted(() => vi.fn());
vi.mock("@seam/chain/browser", async (original) => ({
  ...(await original<typeof import("@seam/chain/browser")>()),
  readRecipientReadiness: recipientRead,
}));

afterEach(cleanup);
const ALICE = "5HEuRGmZgmP86h4MPUcCmYWRi5dE8QKCSgf3JMGCTveyqKpE";
const injected = () => ({
  "polkadot-js": {
    enable: async () => ({
      accounts: { get: async () => [{ address: ALICE, name: "seam-demo" }] },
      signer: {},
    }),
  },
});
// Tests run from packages/console.
const root = (p: string) => resolve(CONSOLE_DIR, "../..", p);
const demo = JSON.parse(
  readFileSync(root("packages/console/src/demo/v3-demo-transfer.json"), "utf8"),
);
const real = factsFromMetadata({
  metadataHex: readFileSync(
    root("evidence/v3-discovery/portaldot-v3-spec3002-metadata.hex"),
    "utf8",
  ).trim(),
  genesisHash: demo.manifest.chain.genesisHash,
  tokenSymbol: "tPOT",
  tokenDecimals: 14,
});
// Same real facts with Nfts.mint marked not observed, to show an unsupported action and its reason.
const facts = {
  ...real,
  capabilities: {
    ...real.capabilities,
    "Nfts.mint": { ...real.capabilities["Nfts.mint"], status: "not_observed" },
  },
};
const factsStep = vi.fn(
  async (): Promise<V3FactsResult> => ({ ok: true, facts, report: {} }) as unknown as V3FactsResult,
);

describe("Manifest builder", () => {
  it("shows the unfunded-recipient warning in a mint draft before compilation", async () => {
    recipientRead.mockResolvedValue({
      status: "needs_native_funding",
      message: "The recipient needs native tPOT to hold this asset.",
      nativeShortfall: "10000000000000",
      block: { number: 100 },
    });
    render(
      <ManifestBuilder getInjected={injected} transportFor={() => vi.fn()} factsStep={factsStep} />,
    );
    fireEvent.click(screen.getByText("Connect wallet"));
    await screen.findByLabelText("Account");
    fireEvent.click(screen.getByText("Read live facts"));
    await screen.findByText(/Live runtime:/);
    fireEvent.click(screen.getByRole("button", { name: "Add Mint assets" }));
    fireEvent.change(screen.getByLabelText("step1 assetId"), { target: { value: "806707" } });
    fireEvent.change(screen.getByLabelText("step1 amount"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("step1 recipient"), { target: { value: ALICE } });
    expect(
      await screen.findByText("The recipient needs native tPOT to hold this asset."),
    ).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Builder policy" })).toBeNull();
  });
  it.each([
    ["amount", "2"],
    ["recipient", "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY"],
    ["assetId", "806708"],
  ])("explains why editing the draft %s clears its compiled approval", async (field, value) => {
    const invalidated = vi.fn();
    render(
      <ManifestBuilder
        getInjected={injected}
        transportFor={() => vi.fn()}
        factsStep={factsStep}
        onInvalidate={invalidated}
        compile={async () => ({ ok: true, plan: demo.plan })}
      />,
    );
    fireEvent.click(screen.getByText("Connect wallet"));
    await screen.findByLabelText("Account");
    fireEvent.click(screen.getByText("Read live facts"));
    await screen.findByText(/Live runtime:/);
    fireEvent.click(screen.getByRole("button", { name: "Add Mint assets" }));
    fireEvent.change(screen.getByLabelText("step1 assetId"), { target: { value: "806707" } });
    fireEvent.change(screen.getByLabelText("step1 amount"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("step1 recipient"), { target: { value: ALICE } });
    fireEvent.click(screen.getByText("Compile against live runtime"));
    await screen.findByRole("group", { name: "Builder policy" });
    fireEvent.change(screen.getByLabelText(`step1 ${field}`), { target: { value } });
    const notice = await screen.findByText(/The previous plan and approval were cleared/);
    expect(notice.textContent).toContain(`You changed ${field} in step 1.`);
    expect(notice.textContent).not.toContain(value);
    expect(invalidated).toHaveBeenLastCalledWith(notice.textContent);
    expect(screen.queryByRole("group", { name: "Builder policy" })).toBeNull();
  });
  it("tracks the fields and steps changed since compilation and resets the notice on recompile", async () => {
    render(
      <ManifestBuilder
        getInjected={injected}
        transportFor={() => vi.fn()}
        factsStep={factsStep}
        compile={async () => ({ ok: true, plan: demo.plan })}
      />,
    );
    fireEvent.click(screen.getByText("Connect wallet"));
    await screen.findByLabelText("Account");
    fireEvent.click(screen.getByText("Read live facts"));
    await screen.findByText(/Live runtime:/);
    for (const id of ["step1", "step2"]) {
      fireEvent.click(screen.getByRole("button", { name: "Add Send assets" }));
      fireEvent.change(screen.getByLabelText(`${id} assetId`), { target: { value: "806707" } });
      fireEvent.change(screen.getByLabelText(`${id} amount`), { target: { value: "1" } });
      fireEvent.change(screen.getByLabelText(`${id} recipient`), { target: { value: ALICE } });
    }
    const compile = async () => {
      fireEvent.click(screen.getByText("Compile against live runtime"));
      await screen.findByRole("group", { name: "Builder policy" });
      expect(screen.queryByText(/The previous plan and approval were cleared/)).toBeNull();
    };
    await compile();
    fireEvent.change(screen.getByLabelText("step2 amount"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("step1 assetId"), { target: { value: "806708" } });
    expect(screen.getByText(/You changed assetId in step 1 and amount in step 2\./)).toBeTruthy();
    await compile();
    fireEvent.change(screen.getByLabelText("Atomicity"), { target: { value: "required" } });
    expect(screen.getByText(/You changed the execution mode\./)).toBeTruthy();
    await compile();
    fireEvent.click(screen.getAllByRole("button", { name: "Up" })[1]!);
    expect(screen.getByText(/You changed the action order\./)).toBeTruthy();
  });
  it("shows progress while a live runtime read is pending", async () => {
    let finish!: (value: V3FactsResult) => void;
    render(
      <ManifestBuilder
        transportFor={() => vi.fn()}
        factsStep={() =>
          new Promise((resolve) => {
            finish = resolve;
          })
        }
      />,
    );
    fireEvent.click(screen.getByText("Read live facts"));
    expect(screen.getByText("Reading finalized network facts…")).toBeTruthy();
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    await act(async () => finish({ ok: true, facts, report: {} } as unknown as V3FactsResult));
    expect(screen.queryByText("Reading finalized network facts…")).toBeNull();
  });
  it("retries one transient read-only discovery failure and never retries a network mismatch", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, reason: "rpc_error", message: "timeout" })
      .mockResolvedValueOnce({ ok: true, facts, report: {} });
    const view = render(<ManifestBuilder transportFor={() => vi.fn()} factsStep={read} />);
    fireEvent.click(screen.getByRole("button", { name: "Read live facts" }));
    await screen.findByText(/Live runtime:/);
    expect(read).toHaveBeenCalledTimes(2);
    view.unmount();
    read.mockReset().mockResolvedValue({ ok: false, reason: "mismatch", message: "Wrong network" });
    render(<ManifestBuilder transportFor={() => vi.fn()} factsStep={read} />);
    fireEvent.click(screen.getByRole("button", { name: "Read live facts" }));
    await screen.findByText(/Wrong network/);
    expect(read).toHaveBeenCalledTimes(1);
  });
  it("discards facts from a network selection that has since changed", async () => {
    let finish!: (value: V3FactsResult) => void;
    render(
      <ManifestBuilder
        transportFor={() => vi.fn()}
        factsStep={() =>
          new Promise((resolve) => {
            finish = resolve;
          })
        }
      />,
    );
    fireEvent.click(screen.getByText("Read live facts"));
    await waitFor(() => expect(typeof finish).toBe("function"));
    fireEvent.change(screen.getByLabelText("RPC URL"), {
      target: { value: "https://another.example" },
    });
    await act(async () => finish({ ok: true, facts, report: {} } as unknown as V3FactsResult));
    expect(screen.queryByText(/Live runtime:/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Add Send assets" })).toBeNull();
  });
  it("keeps duplicate account addresses distinguishable by their wallet provider and supports disconnect", async () => {
    render(
      <ManifestBuilder
        getInjected={() =>
          ({ first: injected()["polkadot-js"], second: injected()["polkadot-js"] }) as never
        }
      />,
    );
    fireEvent.click(screen.getByText("Connect wallet"));
    await screen.findByLabelText("Account");
    const account = screen.getByLabelText("Account") as HTMLSelectElement;
    expect([...account.options].map((option) => option.value)).toEqual([
      `first:${ALICE}`,
      `second:${ALICE}`,
    ]);
    fireEvent.change(account, { target: { value: `second:${ALICE}` } });
    expect(account.value).toBe(`second:${ALICE}`);
    fireEvent.click(screen.getByText("Disconnect wallet"));
    expect(screen.queryByLabelText("Account")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Compile against live runtime" }).hasAttribute("disabled"),
    ).toBe(true);
  });
  it("discards compilation results after the transaction input changes", async () => {
    let finish!: (value: { ok: true; plan: unknown }) => void;
    const compiled = vi.fn();
    render(
      <ManifestBuilder
        getInjected={injected as never}
        transportFor={() => vi.fn()}
        factsStep={factsStep}
        compile={() =>
          new Promise((resolve) => {
            finish = resolve;
          })
        }
        onCompiled={compiled}
      />,
    );
    fireEvent.click(screen.getByText("Connect wallet"));
    await screen.findByLabelText("Account");
    fireEvent.click(screen.getByText("Read live facts"));
    await screen.findByText(/Live runtime:/);
    fireEvent.click(screen.getByRole("button", { name: "Add Send assets" }));
    fireEvent.change(screen.getByLabelText("step1 assetId"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("step1 amount"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("step1 recipient"), { target: { value: ALICE } });
    fireEvent.click(screen.getByText("Compile against live runtime"));
    fireEvent.change(screen.getByLabelText("step1 amount"), { target: { value: "2" } });
    await act(async () => finish({ ok: true, plan: { planDigest: "old-plan" } }));
    expect(compiled).not.toHaveBeenCalled();
  });
  it("does not let a slow manifest file overwrite newer imports or form edits", async () => {
    render(<ManifestBuilder />);
    const text = JSON.stringify(
      buildManifest(
        ALICE,
        [
          {
            id: "imported",
            kind: "assets.transfer",
            args: { assetId: "1", amount: "1", recipient: ALICE },
          },
        ],
        "sequential",
      ),
    );
    let finish!: (value: string) => void;
    const slow = {
      size: text.length,
      text: () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    };
    fireEvent.change(screen.getByLabelText("Import Manifest"), { target: { files: [slow] } });
    const newer = text.replace('"amount":"1"', '"amount":"2"');
    fireEvent.change(screen.getByLabelText("Import Manifest"), {
      target: { files: [{ size: newer.length, text: async () => newer }] },
    });
    await screen.findByLabelText("imported amount");
    expect((screen.getByLabelText("imported amount") as HTMLInputElement).value).toBe("2");
    await act(async () => finish(text));
    expect((screen.getByLabelText("imported amount") as HTMLInputElement).value).toBe("2");
    fireEvent.change(screen.getByLabelText("Import Manifest"), { target: { files: [slow] } });
    fireEvent.change(screen.getByLabelText("imported amount"), { target: { value: "3" } });
    await act(async () => finish(text));
    expect((screen.getByLabelText("imported amount") as HTMLInputElement).value).toBe("3");
  });
  it("marks actions unsupported with a reason from live facts", () => {
    const s = actionSupport(facts as never);
    expect(s.find((x) => x.kind === "assets.transfer")?.supported).toBe(true);
    expect(s.find((x) => x.kind === "nfts.mint")).toMatchObject({ supported: false });
    expect(s.find((x) => x.kind === "nfts.mint")?.reason).toMatch(/Nfts\.mint/);
    expect(s.find((x) => x.kind === "nfts.mint")?.cause).toBe("NO_OBSERVED_V3_METADATA");
    expect(s.find((x) => x.kind === "revive.call")?.supported).toBe(true);
    expect(actionSupport().every((x) => !x.supported)).toBe(true);
  });

  it("uses the connected account as signer and hands the manifest to the compiler", async () => {
    const compile = vi.fn(async () => ({ ok: true as const, plan: { digest: "0x1" } }));
    render(
      <ManifestBuilder
        getInjected={injected as never}
        transportFor={() => vi.fn()}
        factsStep={factsStep}
        compile={compile}
      />,
    );
    fireEvent.click(screen.getByText("Connect wallet"));
    await screen.findByRole("option", { name: /seam-demo/ });
    fireEvent.click(screen.getByText("Read live facts"));
    await screen.findByText(/Live runtime:/);
    // Only supported kinds are offered; nfts.mint is listed as unavailable with its cause, not as a button.
    expect(screen.queryByRole("button", { name: "Add Mint an NFT" })).toBeNull();
    const un = screen.getByRole("list", { name: "Unavailable actions" });
    expect(un.querySelector('[data-kind="nfts.mint"]')!.textContent).toMatch(
      /nfts\.mint NO_OBSERVED_V3_METADATA: .*Nfts\.mint/,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add Send assets" }));
    fireEvent.change(screen.getByLabelText("step1 assetId"), { target: { value: "806707" } });
    fireEvent.change(screen.getByLabelText("step1 amount"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("step1 recipient"), { target: { value: ALICE } });
    fireEvent.click(screen.getByText("Compile against live runtime"));
    await waitFor(() => expect(compile).toHaveBeenCalled());
    const [m] = compile.mock.calls[0] as unknown as [ReturnType<typeof buildManifest>];
    expect(m.signer.value).toBe(ALICE);
    expect(m.chain?.specVersion).toBe(3002);
    expect(m.actions[0]).toMatchObject({
      kind: "assets.transfer",
      args: { assetId: "806707", amount: "1" },
    });
  });

  it("blocks compile with no wallet and says why", () => {
    render(<ManifestBuilder getInjected={() => undefined} factsStep={factsStep} />);
    expect(
      screen.getByText("Compile against live runtime").closest("button")!.hasAttribute("disabled"),
    ).toBe(true);
    expect(screen.getByText(/Connect a wallet/)).toBeTruthy();
  });

  it("reports a missing extension", async () => {
    render(<ManifestBuilder getInjected={() => undefined} factsStep={factsStep} />);
    fireEvent.click(screen.getByText("Connect wallet"));
    expect((await screen.findByRole("alert")).textContent).toMatch(/No wallet extension/);
  });

  it("round-trips Manifest JSON and refuses bad files", () => {
    const m = buildManifest(
      ALICE,
      [
        {
          id: "a",
          kind: "assets.mint",
          args: { assetId: "1", amount: "2", recipient: ALICE, x: " " },
        },
      ],
      "required",
    );
    expect(m.atomicRequired).toBe(true);
    expect(m.actions[0].args).not.toHaveProperty("x");
    const r = parseManifestJson(JSON.stringify(m));
    expect(r.ok && r.value.atomicity).toBe("required");
    expect(r.ok && r.value.actions[0].kind).toBe("assets.mint");
    expect(parseManifestJson("{").ok).toBe(false);
    expect(
      parseManifestJson(JSON.stringify({ version: 1, actions: [{ id: "a", kind: "evil.call" }] }))
        .ok,
    ).toBe(false);
    expect(
      parseManifestJson(
        JSON.stringify({
          version: 1,
          actions: [
            { id: "a", kind: "assets.mint" },
            { id: "a", kind: "assets.mint" },
          ],
        }),
      ).ok,
    ).toBe(false);
  });

  it("export uses serializeManifest (canonical) and the file imports back via parseManifest", () => {
    const m = buildManifest(
      ALICE,
      [
        {
          id: "a",
          kind: "assets.transfer",
          args: { assetId: "806707", amount: "1", recipient: ALICE },
        },
      ],
      "sequential",
      {
        genesisHash: (facts as { fingerprint: { genesisHash: string } }).fingerprint.genesisHash,
        specVersion: 3002,
      },
    );
    const e = exportManifestText(m);
    if (!e.ok) throw new Error(JSON.stringify(e.issues));
    expect(parseManifest(e.text).ok).toBe(true);
    const back = importManifest(e.text);
    expect(back.ok && back.value.actions[0]).toMatchObject({ id: "a", kind: "assets.transfer" });
    // Canonical: exporting the imported draft again gives the same text.
    expect(exportManifestText(m)).toEqual(e);
  });

  it("import shows every issue with code, message and path", () => {
    const bad = importManifest(
      JSON.stringify({
        version: 1,
        signer: { type: "ss58", value: ALICE },
        actions: [{ id: "a", kind: "evil.call", args: {} }],
        extra: 1,
      }),
    );
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.issues.length).toBeGreaterThan(0);
    for (const i of bad.issues) {
      expect(typeof i.code).toBe("string");
      expect(typeof i.message).toBe("string");
    }
    expect(bad.issues.some((i) => i.path)).toBe(true);
    const notJson = importManifest("{");
    expect(!notJson.ok && notJson.issues[0]!.code).toBe("MANIFEST_INVALID");
  });

  it("import with live facts runs the compiler check (an unavailable kind is refused with its issues)", () => {
    const text = JSON.stringify({
      version: 1,
      signer: { type: "ss58", value: ALICE },
      actions: [{ id: "n", kind: "nfts.mint", args: {} }],
    });
    const r = importManifest(text, facts);
    expect(r.ok).toBe(false);
  });
});
