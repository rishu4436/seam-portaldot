import { useState } from "react";
import { api } from "../api";
import { readPools } from "../chain";
import { errText, useApp } from "../ctx";
import { useAsync } from "../hooks";
import { amount, ago, midPrice } from "../format";
import { asPortfolio } from "../portfolio-model";
import { Card, Err, Notice, PageHead, Provenance, Skeleton } from "../ui";
import { poolLabel } from "./Markets";

export function Liquidity() {
  const { user } = useApp();
  const pools = useAsync(() => readPools(), []);
  const pf = useAsync(
    () => api.portfolio(user!).then((r) => asPortfolio(r.portfolio)),
    [user],
    !!user,
  );
  return (
    <>
      <PageHead title="Liquidity" status="read-only">
        Native DEX pools and your share of them. Adding and removing liquidity has been verified on
        testnet with SEAM's tooling; signing it from this app is not enabled yet, so this page only
        reads.
      </PageHead>
      <Card title="Your positions" testId="liquidity-positions">
        {!user && <p className="hint">Connect your wallet to see your LP positions.</p>}
        <Err e={pf.error} retry={pf.reload} />
        {user && pf.loading && <Skeleton rows={2} />}
        {!!pf.data?.incomplete.length && (
          <Notice tone="warn">
            Your portfolio is incomplete. Check Portfolio for details before relying on these
            positions.
          </Notice>
        )}
        {pf.data && !pf.data.incomplete.length && !pf.data.lpPositions.length && (
          <p className="hint">You have no LP positions.</p>
        )}
        {pf.data && pf.data.lpPositions.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Pool</th>
                  <th scope="col" className="num">
                    LP tokens
                  </th>
                  <th scope="col" className="num">
                    tPOT side
                  </th>
                  <th scope="col" className="num">
                    Asset side (base units)
                  </th>
                </tr>
              </thead>
              <tbody>
                {pf.data.lpPositions.map((l) => (
                  <tr key={l.lpTokenId}>
                    <td>tPOT / asset {l.assetId}</td>
                    <td className="num">{l.balance}</td>
                    <td className="num">{amount(l.nativeAmount, 14)}</td>
                    <td className="num">{l.assetAmount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Card title="Pools" testId="liquidity-pools">
        <Err e={pools.error} retry={pools.reload} />
        {pools.data?.stale && (
          <Notice tone="warn">
            This pool snapshot is cached.{" "}
            <button className="link" onClick={() => void pools.reload()} disabled={pools.loading}>
              Check for updates
            </button>
          </Notice>
        )}
        {pools.loading && <Skeleton rows={4} />}
        {pools.data && (
          <>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Pool</th>
                    <th scope="col" className="num">
                      tPOT reserve
                    </th>
                    <th scope="col" className="num">
                      Asset reserve
                    </th>
                    <th scope="col" className="num">
                      Mid price
                    </th>
                    <th scope="col" className="num">
                      LP fee
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {pools.data.pools.map((p) => (
                    <tr key={p.assetId}>
                      <td>tPOT / {poolLabel(p)}</td>
                      <td className="num">{amount(p.nativeReserve, 14, 2)}</td>
                      <td className="num">{amount(p.assetReserve, p.decimals, 2)}</td>
                      <td className="num">
                        {midPrice(p.nativeReserve, p.assetReserve, p.decimals)}
                      </td>
                      <td className="num">{(p.feePpm / 10_000).toFixed(2)}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Provenance>
              Block #{pools.data.block} · read {ago(pools.data.readAt)}. Fee income is not shown:
              SEAM has no verified fee-history source yet, and it will not estimate APR from
              guesses.
            </Provenance>
          </>
        )}
      </Card>
      <ImpermanentLoss />
    </>
  );
}

function ImpermanentLoss() {
  const [entry, setEntry] = useState("1");
  const [now, setNow] = useState("1.5");
  const [r, setR] = useState<{ priceRatio: string; impermanentLoss: string; note: string }>();
  const [e, setE] = useState<string>();
  const run = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setE(undefined);
    try {
      setR(
        (
          await api.calc<{ priceRatio: string; impermanentLoss: string; note: string }>(
            "impermanent-loss",
            { entryPrice: entry, currentPrice: now },
          )
        ).result,
      );
    } catch (x) {
      setE(errText(x));
    }
  };
  return (
    <Card
      title="Impermanent loss calculator"
      sub="Hypothetical, exact maths on the SEAM API"
      testId="il-calc"
    >
      <form className="form-row" onSubmit={(ev) => void run(ev)}>
        <label className="field">
          Entry price
          <input
            className="input"
            inputMode="decimal"
            value={entry}
            onChange={(e) => setEntry(e.target.value)}
          />
        </label>
        <label className="field">
          Current price
          <input
            className="input"
            inputMode="decimal"
            value={now}
            onChange={(e) => setNow(e.target.value)}
          />
        </label>
        <button className="btn">Calculate</button>
      </form>
      <Err e={e} />
      {r && (
        <Notice tone="info">
          Price ratio {r.priceRatio} → impermanent loss{" "}
          <b data-testid="il-result">{(Number(r.impermanentLoss) * 100).toFixed(4)}%</b> versus
          holding. {r.note}
        </Notice>
      )}
    </Card>
  );
}
