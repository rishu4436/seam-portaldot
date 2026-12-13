import { createContext, useContext } from "react";
import type { KvmConnection } from "./wallet";
import type { ModuleId } from "./modules";

export interface AppCtx {
  /** Signed-in native (SS58) account, verified by the API's wallet challenge. */
  user: string | null;
  /** pallet-revive H160 derived from the signed-in account. */
  h160: string | null;
  kvm: KvmConnection | null;
  pro: boolean;
  go: (t: ModuleId, asset?: number) => void;
  openWallet: () => void;
}
export const Ctx = createContext<AppCtx>({
  user: null,
  h160: null,
  kvm: null,
  pro: false,
  go: () => undefined,
  openWallet: () => undefined,
});
export const useApp = () => useContext(Ctx);

export const errText = (e: unknown): string => {
  const x = e as { status?: number; message?: string } | undefined;
  if (x && typeof x === "object" && "status" in x && x.status === 503)
    return `Not available on this server: ${x.message}`;
  return e instanceof Error ? e.message : String(e);
};
