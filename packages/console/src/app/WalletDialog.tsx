import { useEffect, useRef, useState } from "react";
import { api, session } from "./api";
import { errText } from "./ctx";
import { short } from "./format";
import { Dialog, Err, Loading } from "./ui";
import {
  KVM,
  connectKvm,
  evmProvider,
  extFor,
  injectedWallets,
  listAccounts,
  reviveH160,
  signMessage,
  switchToKvm,
  walletLabel,
  type KvmConnection,
  type WalletAccount,
} from "./wallet";

export default function WalletDialog({
  open,
  onClose,
  user,
  kvm,
  setKvm,
  onSignedIn,
  onSignOut,
}: {
  open: boolean;
  onClose: () => void;
  user: string | null;
  kvm: KvmConnection | null;
  setKvm: (k: KvmConnection | null) => void;
  onSignedIn: (address: string, h160: string) => void;
  onSignOut: () => void;
}) {
  const [accounts, setAccounts] = useState<WalletAccount[]>();
  const [errs, setErrs] = useState<string[]>([]);
  const [busy, setBusy] = useState<string>();
  const [e, setE] = useState<string>();
  const [kvmErr, setKvmErr] = useState<string>();
  const active = useRef(false);
  const wallets = open ? injectedWallets() : [];
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    if (!open || user) return;
    setE(undefined);
    if (!injectedWallets().length) return setAccounts([]);
    listAccounts()
      .then((r) => (setAccounts(r.accounts), setErrs(r.errors)))
      .catch((x) => setE(errText(x)));
  }, [open, user]);
  const signIn = async (a: WalletAccount) => {
    setBusy(a.address);
    setE(undefined);
    try {
      const { message } = await api.challenge(a.address);
      if (!active.current) return;
      const signature = await signMessage(extFor(a.source), a.address, message);
      if (!active.current) return;
      const v = await api.verify(message, signature);
      if (!active.current) return;
      const address = v.address ?? a.address;
      const h160 = reviveH160(address);
      session.set(v.token);
      onSignedIn(address, h160);
    } catch (x) {
      setE(errText(x));
    } finally {
      setBusy(undefined);
    }
  };
  const kvmConnect = async () => {
    setKvmErr(undefined);
    try {
      const connected = await connectKvm();
      if (active.current) setKvm(connected);
    } catch (x) {
      setKvmErr(errText(x));
    }
  };
  const kvmSwitch = async () => {
    setKvmErr(undefined);
    try {
      await switchToKvm();
      if (!active.current) return;
      const connected = await connectKvm();
      if (active.current) setKvm(connected);
    } catch (x) {
      setKvmErr(errText(x));
    }
  };
  return (
    <Dialog open={open} onClose={onClose} title={user ? "Your wallets" : "Connect a wallet"}>
      <section className="wallet-sec">
        <h3>Portaldot native account</h3>
        <p className="hint">
          Sign a one-time message to prove you own the account. It is not a transaction, costs
          nothing and expires. SEAM never asks for your seed phrase or private key.
        </p>
        {user ? (
          <div className="acct">
            <span className="avatar" aria-hidden="true" />
            <div>
              <b>Signed in</b>
              <code>{user}</code>
              <small>KVM (revive) address derived from this account: {reviveH160(user)}</small>
            </div>
            <button className="btn ghost" onClick={onSignOut}>
              Sign out
            </button>
          </div>
        ) : !wallets.length ? (
          <div className="empty">
            <p className="empty-title">No Polkadot wallet extension found</p>
            <div className="empty-body">
              Install{" "}
              <a href="https://polkadot.js.org/extension/" target="_blank" rel="noreferrer">
                polkadot.js extension
              </a>{" "}
              and create or import a Portaldot account, then reload this page. Other Substrate
              extensions that inject the same interface may work but are not yet tested by SEAM.
            </div>
          </div>
        ) : !accounts ? (
          <Loading label="Asking your wallet for accounts…" />
        ) : (
          <ul className="acct-list">
            {accounts.map((a) => (
              <li key={`${a.source}:${a.address}`}>
                <button
                  className="acct-btn"
                  data-testid="account-option"
                  disabled={!!busy}
                  onClick={() => void signIn(a)}
                >
                  <span className="avatar" aria-hidden="true" />
                  <span>
                    <b>{a.name ?? "Account"}</b>
                    <small>
                      {short(a.address, 8, 6)} · {walletLabel(a.source)}
                    </small>
                  </span>
                  <span className="go">
                    {busy === a.address ? "Check your wallet…" : "Sign in"}
                  </span>
                </button>
              </li>
            ))}
            {!accounts.length && (
              <li className="hint">Your wallet shared no Substrate accounts.</li>
            )}
          </ul>
        )}
        {errs.map((x) => (
          <p className="hint" key={x}>
            {x}
          </p>
        ))}
        <Err e={e} />
      </section>
      <section className="wallet-sec">
        <h3>
          KVM (EVM) account <span className="badge badge-read-only">Read-only</span>
        </h3>
        <p className="hint">
          Portaldot documents MetaMask for KVM (chain {KVM.chainId}, {KVM.symbol}, 18 decimals).
          SEAM can connect, check the network and read the balance. It does not yet send KVM
          transactions from MetaMask, and it treats this address as a separate account unless an
          on-chain mapping is proven.
        </p>
        {kvm ? (
          <div className="acct">
            <span className="avatar evm" aria-hidden="true" />
            <div>
              <b>{kvm.isMetaMask ? "MetaMask" : "EVM wallet"}</b>
              <code>{kvm.address}</code>
              <small>
                {kvm.onKvm ? "On Portaldot KVM testnet" : `Wrong network (chain ${kvm.chainId})`}
              </small>
            </div>
            {!kvm.onKvm && (
              <button className="btn" onClick={() => void kvmSwitch()}>
                Switch network
              </button>
            )}
          </div>
        ) : (
          <button className="btn" onClick={() => void kvmConnect()} disabled={!evmProvider()}>
            {evmProvider() ? "Connect MetaMask" : "MetaMask not detected"}
          </button>
        )}
        <Err e={kvmErr} />
      </section>
    </Dialog>
  );
}
