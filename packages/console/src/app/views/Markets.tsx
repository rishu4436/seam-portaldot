import { useRef, useState } from "react";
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
  const force = useRef(false);
  const pools = useAsync(() => {
    const fresh = force.current;
    force.current = false;
    return readPools(fresh);
  }, []);
  const health = useAsync(() => api.health(), []);
  const [q, setQ] = useState("");
  const list = (pools.data?.pools ?? [])
    .filter(
      (p) => !q.trim() || `${p.symbol} ${p.assetId}`.toLowerCase().includes(q.trim().toLowerCase()),
    )
    .sort((a, b) => {
      const n = BigInt(b.nativeReserve) - BigInt(a.nativeReserve);
      return n > 0n ? 1 : n < 0n ? -1 : a.assetId - b.assetId;
    });
  return (
    <>
      <PageHead title="Markets" status="read-only">
        Compare Portaldot V3 pools by reserve size. Swap quotes can differ from these mid prices.
      </PageHead>
      <Card
        title="Native DEX pools"
        sub={
          pools.data
            ? list.length +
              " of " +
              pools.data.pools.length +
              " pools · Block #" +
              pools.data.block.toLocaleString("en-US")
            : undefined
        }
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
            <button
              className="btn ghost sm"
              disabled={pools.loading}
              onClick={() => {
                force.current = true;
                void pools.reload();
              }}
            >
              Refresh
            </button>
          </>
        }
      >
        <Err e={pools.error} retry={pools.reload} />
        {pools.loading && (
          <p role="status" className="hint">
            {pools.data ? "Refreshing pools…" : "Reading native pools from Portaldot…"}
          </p>
        )}
        {pools.loading && !pools.data && <Skeleton rows={5} />}
        {pools.data?.stale && (
          <Notice tone="warn">
            Showing a cached snapshot from {ago(pools.data.readAt)}. Refresh for newer prices before
            comparing pools.
          </Notice>
        )}
        {pools.data && !list.length && (
          <Empty title={q.trim() ? "No pools match" : "No tradable pools were returned"}>
            {q && (
              <button className="link" onClick={() => setQ("")}>
                Clear filter
              </button>
            )}
          </Empty>
        )}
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
                      <div className="market-asset">
                        <span
                          aria-hidden="true"
                          className={"asset-initial tint-" + (p.assetId % 4)}
                        >
                          {poolLabel(p).charAt(0).toUpperCase()}
                        </span>
                        <span>
                          <b>{poolLabel(p)}</b>
                          <small className="muted">
                            #{p.assetId} · {p.decimals} decimals
                          </small>
                        </span>
                      </div>
                    </td>
                    <td className="num" data-label="Price (tPOT)">
                      {midPrice(p.nativeReserve, p.assetReserve, p.decimals)}
                    </td>
                    <td className="num" data-label="tPOT reserve">
                      {amount(p.nativeReserve, 14, 2)}
                    </td>
                    <td className="num" data-label="Asset reserve">
                      {amount(p.assetReserve, p.decimals, 2)}
                    </td>
                    <td className="num" data-label="Fee">
                      {(p.feePpm / 10_000).toFixed(2)}%
                    </td>
                    <td>
                      <button
                        className="btn sm trade-asset"
                        aria-label={"Swap asset " + p.assetId}
                        onClick={() => go("swap", p.assetId)}
                      >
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
        {health.loading ? (
          <Skeleton rows={1} />
        ) : health.error ? (
          <Err e={health.error} retry={health.reload} />
        ) : health.data?.marketData === "configured" ? (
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
