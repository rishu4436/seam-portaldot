// Swap page: the console's verified native-DEX swap workspace (quote, review, sign in the user's wallet, verify events).
import NativeSwapWorkspace from "../../components/NativeSwapWorkspace";
import "../../components/defi.css";
import { useApp } from "../ctx";
import { Card, Notice, PageHead } from "../ui";

export default function Swap({ asset }: { asset?: number }) {
  const { user } = useApp();
  return (
    <>
      <PageHead title="Swap" status="testnet">
        Review the amounts, slippage and fee before signing. SEAM checks the result on chain.
      </PageHead>
      <Notice tone="warn">
        Test tokens have no real value. Pools are thin. Quotes expire after two minutes and are
        checked again before signing.
      </Notice>
      <Card testId="swap" className="swap-host">
        <NativeSwapWorkspace
          key={user}
          preferredAccount={user}
          initialAsset={asset}
          onBusyChange={() => undefined}
          embedded
        />
      </Card>
    </>
  );
}
