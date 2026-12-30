import { useState, useEffect } from "react";
import { PercentLines, rs, pct } from "../../components/common/PercentLines.jsx";
import { Line, ShowMore } from "../../components/common/Lines.jsx";
import portfolioApi from "../../lib/api/portfolio.js";
import { andList } from "./BridgeTrades.jsx";
import { Outlook } from "./PortfolioTab.jsx";

// What the model would hold with your money, from GET
// /api/portfolio/optimal-holdings. Without a portfolio it shows shares of 100.
function OptimalHoldings({ result, refreshKey, onSelectTicker }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    portfolioApi.getOptimalHoldings().then(d => { if (!cancelled) setData(d); }).catch(err => { if (!cancelled) setError(err); });
    return () => { cancelled = true; };
  }, [result.id, refreshKey]);

  if (error) return <p className="note" role="alert">{error.message}</p>;
  if (!data) return <p className="note">Loading the model's portfolio…</p>;

  const { optimalHoldings: held, hasPriceData, pricedValue, totalWeight, closedStocks, projection } = data;
  if (!held.length) return <p className="calm-lead">The model is in cash, so it holds no stocks right now.</p>;

  const base = hasPriceData ? pricedValue : 100;
  const rows = held.map(h => ({ ...h, value: h.weight * base, note: hasPriceData && h.units > 0 ? `${h.units.toLocaleString("en-US")} shares` : "" }));
  const words = h => (!hasPriceData ? `${pct(h.weight)} of the money`
    : h.units === 0 ? `Its ${pct(h.weight)} share is less than the price of one share` : `${h.note}, ${pct(h.weight)} of the money`);
  return (<>
    {hasPriceData && <PercentLines items={rows} total={base} cash={Math.max(0, 1 - totalWeight) * base} caption={`Your money, split the way the model would across ${held.length} stocks`} />}
    <div style={{ marginTop: hasPriceData ? 40 : 0 }}>
      <ShowMore items={rows} first={5} render={h => (
        <Line key={h.ticker} name={h.ticker} text={words(h)} end={hasPriceData ? rs(h.value) : h.price ? rs(h.price) : null} onClick={() => onSelectTicker?.(h.ticker)} />
      )} />
    </div>
    {hasPriceData && <Outlook projection={projection} start="With this portfolio" />}
    {closedStocks?.length > 0 && <p className="note">{andList(closedStocks)} {closedStocks.length === 1 ? "has" : "have"} not traded lately, so the model leaves {closedStocks.length === 1 ? "it" : "them"} out.</p>}
  </>);
}

export { OptimalHoldings };
