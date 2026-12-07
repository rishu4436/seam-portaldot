// Swap page: the console's verified native-DEX swap workspace (quote, review, sign in the user's wallet, verify events).
import NativeSwapWorkspace from "../../components/NativeSwapWorkspace";
import "../../components/defi.css";
import { Card, Notice, PageHead } from "../ui";

export default function Swap() {
  return (
    <>
      <PageHead title="Swap" status="testnet">
        Swap tPOT and assets on the Portaldot native DEX. You review the exact amounts, slippage
        limit and fee, then sign in your own wallet. SEAM checks the on-chain events afterwards.
      </PageHead>
      <Notice tone="warn">
        Testnet only: assets have no value and pools are thin. Quotes expire after 2 minutes and are
        re-checked before your wallet is asked to sign. No unlimited approvals are requested.
      </Notice>
      <Card testId="swap" className="swap-host">
        <NativeSwapWorkspace onBusyChange={() => undefined} embedded />
      </Card>
    </>
  );
}
