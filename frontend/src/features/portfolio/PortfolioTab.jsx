import { useState, useEffect } from "react";
import { PercentLines, rs, pct } from "../../components/common/PercentLines.jsx";
import { Line, ShowMore } from "../../components/common/Lines.jsx";
import portfolioApi from "../../lib/api/portfolio.js";
import { andList } from "./BridgeTrades.jsx";

// The middle outcome of the backend's five-year simulation, in one sentence.
function Outlook({ projection, start }) {
  const mid = projection?.[projection.length - 1]?.p50;
  if (!Number.isFinite(mid)) return null;
  return <p className="calm-foot">{start}, the middle guess for five years from now is {rs(Math.round(mid / 1000) * 1000)}. It is based on past swings, not a forecast.</p>;
}

// What you hold, from GET /api/portfolio/holdings.
function PortfolioTab({ result, refreshKey, onSelectTicker }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    portfolioApi.getHoldings().then(d => { if (!cancelled) setData(d); }).catch(err => { if (!cancelled) setError(err); });
    return () => { cancelled = true; };
  }, [result.id, refreshKey]);

  if (error) return <p className="note" role="alert">{error.message}</p>;
  if (!data) return <p className="note">Loading your holdings…</p>;

  const total = data.pricedValue;
  const priced = data.holdings.filter(e => e.value > 0).sort((a, b) => b.value - a.value)
    .map(e => ({ ticker: e.symbol, value: e.value, note: `${e.quantity.toLocaleString("en-US")} shares` }));
  const unpriced = data.holdings.filter(e => e.value === null).map(e => e.symbol);

  return (<>
    {priced.length > 0 ? (<>
      <PercentLines items={priced} total={total} caption={`in ${priced.length} stock${priced.length === 1 ? "" : "s"}`} />
      <div style={{ marginTop: 40 }}>
        <ShowMore items={priced} first={5} render={e => (
          <Line key={e.ticker} name={e.ticker} text={`${e.note}, ${pct(e.value / total)} of your money`} end={rs(e.value)} onClick={() => onSelectTicker?.(e.ticker)} />
        )} />
      </div>
      <Outlook projection={data.projection} start="If you change nothing" />
    </>) : <p className="note">None of your stocks has a price right now.</p>}
    {unpriced.length > 0 && <p className="note">No price was found for {andList(unpriced)}, so {unpriced.length === 1 ? "it is" : "they are"} left out.</p>}
  </>);
}

export { PortfolioTab, Outlook };
