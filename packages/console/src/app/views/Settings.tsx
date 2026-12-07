import { useState } from "react";
import { api } from "../api";
import { errText, useApp } from "../ctx";
import { useAsync } from "../hooks";
import { EVM_DECIMALS, EVM_PER_NATIVE, NATIVE_DECIMALS } from "../format";
import { Card, Err, Notice, PageHead } from "../ui";

export function Settings({
  pro,
  setPro,
  theme,
  setTheme,
}: {
  pro: boolean;
  setPro: (v: boolean) => void;
  theme: "dark" | "light";
  setTheme: (t: "dark" | "light") => void;
}) {
  const { user, h160, kvm, openWallet } = useApp();
  return (
    <>
      <PageHead title="Settings">
        Your wallets, display preferences and what SEAM remembers.
      </PageHead>
      <div className="grid two">
        <Card title="Display">
          <fieldset className="opts">
            <legend>Theme</legend>
            {(["dark", "light"] as const).map((t) => (
              <label key={t} className="opt">
                <input
                  type="radio"
                  name="theme"
                  checked={theme === t}
                  onChange={() => setTheme(t)}
                />{" "}
                {t === "dark" ? "Dark" : "Light"}
              </label>
            ))}
          </fieldset>
          <fieldset className="opts">
            <legend>Experience</legend>
            <label className="opt">
              <input type="radio" name="mode" checked={!pro} onChange={() => setPro(false)} />{" "}
              Beginner: plain language, fewer technical details
            </label>
            <label className="opt">
              <input type="radio" name="mode" checked={pro} onChange={() => setPro(true)} />{" "}
              Professional: raw ids, routers and block data
            </label>
          </fieldset>
        </Card>
        <Card title="Accounts">
          {user ? (
            <ul className="kv">
              <li>
                <span>Native (SS58)</span>
                <code>{user}</code>
              </li>
              <li>
                <span>Revive H160 (derived)</span>
                <code>{h160}</code>
              </li>
              <li>
                <span>MetaMask (KVM)</span>
                <code>{kvm ? kvm.address : "not connected"}</code>
              </li>
            </ul>
          ) : (
            <button className="btn primary" onClick={openWallet}>
              Connect wallet
            </button>
          )}
          <Notice tone="info">
            Native balances use {NATIVE_DECIMALS} decimals; the KVM (EVM) RPC shows the same tPOT
            with {EVM_DECIMALS} decimals, so 1 native unit = {EVM_PER_NATIVE.toString()} EVM wei.
            SEAM refuses amounts that cannot be represented natively instead of rounding them. A
            MetaMask address is a separate account unless an on-chain mapping is proven.
          </Notice>
        </Card>
      </div>
      <Memory />
    </>
  );
}

function Memory() {
  const { user } = useApp();
  const mem = useAsync(() => api.memory().then((r) => r.preferences), [user], !!user);
  const [e, setE] = useState<string>();
  const [saved, setSaved] = useState("");
  const p = mem.data;
  if (!user)
    return (
      <Card title="What SEAM remembers">
        <p className="hint">Sign in with your wallet to see this.</p>
      </Card>
    );
  const save = async (ev: React.FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const f = new FormData(ev.currentTarget);
    const num = (k: string) => {
      const v = String(f.get(k) ?? "").trim();
      return v === "" ? null : Math.round(Number(v) * 100);
    };
    const wl = String(f.get("watchlist") ?? "")
      .split(",")
      .map((x) => x.trim().toUpperCase())
      .filter(Boolean);
    setE(undefined);
    setSaved("");
    try {
      const r = await api.saveMemory({
        riskTolerance: f.get("riskTolerance") || null,
        maxBorrowAprBps: num("maxBorrowApr"),
        maxRefinanceAprBps: num("maxRefinanceApr"),
        watchlist: wl.length ? wl : null,
        note: String(f.get("note") ?? "").trim() || null,
      });
      mem.setData(r.preferences);
      setSaved("Saved.");
    } catch (x) {
      setE(errText(x));
    }
  };
  const forgetAll = async () => {
    try {
      mem.setData((await api.forget()).preferences);
      setSaved("Everything deleted.");
    } catch (x) {
      setE(errText(x));
    }
  };
  return (
    <Card
      title="What SEAM remembers"
      testId="settings"
      sub="Only you write these. The agent reads them; AI models never see them. Delete them any time."
    >
      <Err e={e ?? mem.error} />
      {p && (
        <form className="form-grid" onSubmit={(ev) => void save(ev)} key={JSON.stringify(p)}>
          <label className="field">
            Risk tolerance
            <select
              className="input"
              name="riskTolerance"
              defaultValue={p.riskTolerance ?? ""}
              aria-label="Risk tolerance"
            >
              <option value="">not set</option>
              <option value="low">low</option>
              <option value="medium">medium</option>
              <option value="high">high</option>
            </select>
          </label>
          <label className="field">
            Max borrowing APR %
            <input
              className="input"
              name="maxBorrowApr"
              inputMode="decimal"
              aria-label="Max borrowing APR"
              defaultValue={p.maxBorrowAprBps !== undefined ? String(p.maxBorrowAprBps / 100) : ""}
            />
          </label>
          <label className="field">
            Max refinancing APR %
            <input
              className="input"
              name="maxRefinanceApr"
              inputMode="decimal"
              aria-label="Max refinancing APR"
              defaultValue={
                p.maxRefinanceAprBps !== undefined ? String(p.maxRefinanceAprBps / 100) : ""
              }
            />
          </label>
          <label className="field">
            Watchlist (comma separated)
            <input
              className="input"
              name="watchlist"
              aria-label="Watchlist"
              defaultValue={(p.watchlist ?? []).join(", ")}
            />
          </label>
          <label className="field wide">
            Note (280 max)
            <textarea
              className="input"
              name="note"
              maxLength={280}
              aria-label="Note"
              defaultValue={p.note ?? ""}
            />
          </label>
          <div className="form-actions">
            <button className="btn primary">Save</button>
            <button type="button" className="btn danger" onClick={() => void forgetAll()}>
              Delete everything
            </button>
            <span className="hint" role="status">
              {saved}
            </span>
          </div>
        </form>
      )}
    </Card>
  );
}
