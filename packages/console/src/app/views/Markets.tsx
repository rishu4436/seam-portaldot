import { useState } from "react";
import { api } from "../api";
import { readPools, type NativePool } from "../chain";
import { useApp } from "../ctx";
import { useAsync } from "../hooks";
import { amount, ago, midPrice } from "../format";
import { Card, Empty, Err, Notice, PageHead, Provenance, Skeleton } from "../ui";

export function poolLabel(p: NativePool) {
  return p.symbol && p.symbol !== String(p.assetId) ? `${p.symbol}` : `Asset ${p.assetId}`;
}

export function Markets() {
  const { go } = useApp();
  const pools = useAsync(() => readPools(), []);
  const health = useAsync(() => api.health(), []);
  const [q, setQ] = useState("");
  const list = (pools.data?.pools ?? [])
    .filter((p) => !q || `${p.symbol} ${p.assetId}`.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => (BigInt(b.nativeReserve) > BigInt(a.nativeReserve) ? 1 : -1));
  return (
    <>
      <PageHead title="Markets" status="read-only">
        Every native DEX pool on Portaldot V3, read live from the chain. Prices are pool mid prices
        in tPOT, not exchange quotes.
      </PageHead>
      <Card
        title="Native DEX pools"
        testId="markets"
        actions={
          <>
            <input
              className="input sm"
              aria-label="Filter pools"
              placeholder="Filter by symbol or id"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
            <button className="btn ghost sm" onClick={() => (void readPools(true), pools.reload())}>
              Refresh
            </button>
          </>
        }
      >
        <Err e={pools.error} retry={pools.reload} />
        {pools.loading && <Skeleton rows={5} />}
        {pools.data && !list.length && <Empty title="No pools match" />}
        {pools.data && list.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Asset</th>
                  <th scope="col" className="num">
                    Price (tPOT)
                  </th>
                  <th scope="col" className="num">
                    tPOT reserve
                  </th>
                  <th scope="col" className="num">
                    Asset reserve
                  </th>
                  <th scope="col" className="num">
                    Fee
                  </th>
                  <th scope="col" />
                </tr>
              </thead>
              <tbody>
                {list.map((p) => (
                  <tr key={p.assetId} data-pool={p.assetId}>
                    <td>
                      <b>{poolLabel(p)}</b>{" "}
                      <small className="muted">
                        #{p.assetId} · {p.decimals} dp
                      </small>
                    </td>
                    <td className="num">{midPrice(p.nativeReserve, p.assetReserve, p.decimals)}</td>
                    <td className="num">{amount(p.nativeReserve, 14, 2)}</td>
                    <td className="num">{amount(p.assetReserve, p.decimals, 2)}</td>
                    <td className="num">{(p.feePpm / 10_000).toFixed(2)}%</td>
                    <td>
                      <button className="btn ghost sm" onClick={() => go("swap")}>
                        Swap
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {pools.data && pools.data.failed.length > 0 && (
          <Notice tone="warn">
            Incomplete: {pools.data.failed.length} pool
            {pools.data.failed.length === 1 ? "" : "s"} (asset {pools.data.failed.join(", ")}) could
            not be read from the node. Refresh to try again.
          </Notice>
        )}
        {pools.data && (
          <Provenance>
            {pools.data.pools.length} tradable pools
            {pools.data.unusable.length > 0 &&
              ` (${pools.data.unusable.length} more frozen or empty, not shown)`}{" "}
            · Portaldot V3 block #{pools.data.block} · read {ago(pools.data.readAt)} · thin testnet
            liquidity: large trades move prices a lot.
          </Provenance>
        )}
      </Card>
      <Card title="External market data">
        {health.data?.marketData === "configured" ? (
          <p>CoinGecko / CoinMarketCap adapters are configured on the API.</p>
        ) : (
          <Notice tone="info">
            CoinGecko and CoinMarketCap prices are not shown yet: the provider API keys are not
            configured on the server
            {health.data?.missingProviderKeys.length
              ? ` (missing: ${health.data.missingProviderKeys.join(", ")})`
              : ""}
            . SEAM shows nothing rather than stale or invented prices.
          </Notice>
        )}
      </Card>
    </>
  );
}
