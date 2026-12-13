import { useState } from "react";
import { api, clearPortfolio, type StressRow } from "../api";
import { errText, useApp } from "../ctx";
import { useAsync } from "../hooks";
import { amount, units } from "../format";
import { asPortfolio, holdingLabel, valueWad, type Holding } from "../portfolio-model";
import { Card, Empty, Err, Icon, Notice, PageHead, Provenance, Skeleton, Stat } from "../ui";

export function SignInPrompt({ what }: { what: string }) {
  const { openWallet } = useApp();
  return (
    <Card>
      <Empty title={`Connect your wallet to see ${what}`}>
        <p>
          Sign in with your wallet to see this. Signing in is a free message, not a transaction.
        </p>
        <button className="btn primary" onClick={openWallet}>
          <Icon name="wallet" /> Connect wallet
        </button>
      </Empty>
    </Card>
  );
}

export function Portfolio() {
  const { user, pro } = useApp();
  const pf = useAsync(
    () => api.portfolio(user!).then((r) => asPortfolio(r.portfolio)),
    [user],
    !!user,
  );
  if (!user)
    return (
      <>
        <PageHead title="Portfolio" status="read-only">
          Live balances, liquidity positions and stress tests for your Portaldot V3 account.
        </PageHead>
        <SignInPrompt what="your portfolio" />
      </>
    );
  const p = pf.data;
  const v = p?.valuation;
  const refresh = () => {
    clearPortfolio();
    pf.reload();
  };
  return (
    <>
      <PageHead title="Portfolio" status="read-only">
        Read live from Portaldot V3 at one block. Values are in tPOT using native DEX mid prices.
      </PageHead>
      <Card
        testId="portfolio"
        title="Holdings"
        actions={
          <button className="btn ghost sm" onClick={refresh} disabled={pf.loading}>
            Refresh
          </button>
        }
      >
        <Err e={pf.error} retry={refresh} />
        {pf.loading && (
          <p role="status" className="hint">
            {p
              ? "Refreshing balances…"
              : "Reading balances and liquidity positions from Portaldot…"}
          </p>
        )}
        {pf.loading && !p && <Skeleton rows={4} />}
        {p && (
          <>
            <div className="grid stats inner">
              <Stat
                label="Net worth"
                testId="net-worth"
                value={
                  <>
                    {units(v?.netWorthWad ?? null, 18)} tPOT
                    {v?.complete === false && (
                      <small className="lb">
                        {" "}
                        (lower bound ·{" "}
                        {v.unpriced?.length
                          ? "some holdings have no reliable price"
                          : "some reads are incomplete"}
                        )
                      </small>
                    )}
                  </>
                }
              />
              <Stat label="Gross assets" value={`${amount(v?.grossAssetsWad ?? null, 18)} tPOT`} />
              <Stat
                label="Debt"
                value={`${amount(v?.debtWad ?? null, 18)} tPOT`}
                hint="Loans are shown in Credit"
              />
            </div>
            {!p.holdings.length ? (
              p.incomplete.length ? (
                <Empty title="Balances could not be confirmed">
                  Refresh to check the missing balances.
                </Empty>
              ) : (
                <Empty title="No balances on Portaldot V3 yet">
                  Get test tPOT from the Portaldot team or faucet, then refresh.
                </Empty>
              )
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Holding</th>
                      <th scope="col" className="num">
                        Amount
                      </th>
                      <th scope="col" className="num">
                        Value (tPOT)
                      </th>
                      <th scope="col">Price</th>
                    </tr>
                  </thead>
                  <tbody>
                    {p.holdings.map((h) => {
                      const val = valueWad(h);
                      return (
                        <tr key={h.id} data-holding={h.id}>
                          <td>
                            <b>{holdingLabel(h)}</b>
                            {pro && <small className="mono"> {h.id}</small>}
                          </td>
                          <td className="num">
                            {amount(h.amount, h.decimals, 6)}
                            {!h.price && h.decimals === 0 && (
                              <small className="muted"> base units</small>
                            )}
                          </td>
                          <td className="num">{val === null ? "—" : amount(val, 18)}</td>
                          <td>{h.price ? "DEX mid" : <span className="muted">no price</span>}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {p.incomplete.map((x) => (
              <Notice key={x} tone="warn">
                {x}
              </Notice>
            ))}
            <Provenance>
              Block #{p.block?.number ?? "?"} · prices: {p.priceSource ?? "unknown"} · unpriced
              holdings count as unknown, never as zero.
            </Provenance>
          </>
        )}
      </Card>
      {p && p.lpPositions.length > 0 && (
        <Card title="Liquidity positions" testId="lp-positions">
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Pool</th>
                  <th scope="col" className="num">
                    Share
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
                {p.lpPositions.map((l) => (
                  <tr key={l.lpTokenId}>
                    <td>tPOT / asset {l.assetId}</td>
                    <td className="num">
                      {BigInt(l.supply) > 0n
                        ? `${units(((BigInt(l.balance) * 1_000_000n) / BigInt(l.supply)).toString(), 4)}%`
                        : "—"}
                    </td>
                    <td className="num">{amount(l.nativeAmount, 14)}</td>
                    <td className="num">{l.assetAmount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
      {p && <Stress holdings={p.holdings} />}
    </>
  );
}

function Stress({ holdings }: { holdings: Holding[] }) {
  const priced = holdings.filter(
    (h) => h.price && !h.id.startsWith("native") && h.kind !== "lp" && BigInt(h.amount) > 0n,
  );
  const [shock, setShock] = useState(20);
  const [rows, setRows] = useState<StressRow[]>();
  const [e, setE] = useState<string>();
  const [busy, setBusy] = useState(false);
  const all = holdings.filter((h) => h.price && BigInt(h.amount) > 0n);
  const run = async () => {
    setBusy(true);
    setE(undefined);
    try {
      const mult = (1 - shock / 100).toFixed(4);
      const r = await api.calc<StressRow[]>("stress", {
        holdings: all.slice(0, 32).map((h) => ({
          assetId: h.assetId,
          amount: units(h.amount, h.decimals),
          price: units(h.price!.priceWad, 18),
        })),
        scenarios: [
          {
            name: `Non-tPOT assets −${shock}%`,
            shocks: Object.fromEntries(priced.map((h) => [h.assetId, mult])),
          },
          {
            name: "Non-tPOT assets −50%",
            shocks: Object.fromEntries(priced.map((h) => [h.assetId, "0.5"])),
          },
        ],
      });
      setRows(r.result);
    } catch (x) {
      setE(errText(x));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card
      title="Stress test"
      sub="Hypothetical: what your tPOT value would be if asset prices fell"
      testId="stress"
    >
      {!priced.length ? (
        <p className="hint">
          Stress tests need at least one priced non-tPOT asset. Values are measured in tPOT, so a
          tPOT move alone does not change them.
        </p>
      ) : (
        <>
          <label className="field inline">
            Price drop
            <input
              type="range"
              min={5}
              max={90}
              step={5}
              value={shock}
              aria-label="Price drop percent"
              onChange={(ev) => setShock(Number(ev.target.value))}
            />
            <b>{shock}%</b>
          </label>
          <button className="btn" disabled={busy} onClick={() => void run()}>
            Run stress test
          </button>
          <Err e={e} />
          {rows && (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Scenario</th>
                    <th scope="col" className="num">
                      Before
                    </th>
                    <th scope="col" className="num">
                      After
                    </th>
                    <th scope="col" className="num">
                      Change
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.name}>
                      <td>{r.name}</td>
                      <td className="num">{r.before}</td>
                      <td className="num">{r.after}</td>
                      <td className="num">{String(r.change ?? "")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <Provenance>
            Computed by the SEAM API from your live holdings and prices. Not a forecast.
          </Provenance>
        </>
      )}
    </Card>
  );
}
