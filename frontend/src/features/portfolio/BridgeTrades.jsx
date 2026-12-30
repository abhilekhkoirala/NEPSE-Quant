import { useState } from "react";
import { rs } from "../../components/common/PercentLines.jsx";
import { Line, ShowMore } from "../../components/common/Lines.jsx";

const shares = n => `${n.toLocaleString("en-US")} share${n === 1 ? "" : "s"}`;
const sum = (rows, f) => rows.reduce((a, r) => a + f(r), 0);
const andList = xs => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

function Side({ title, rows, empty, onSelectTicker }) {
  return (
    <section>
      <h2 className="calm-title" style={{ marginBottom: 4 }}>{title}</h2>
      <p className="calm-about" style={{ marginTop: 0 }}>{rows.length ? rs(sum(rows, r => r.value)) : empty}</p>
      <ShowMore items={rows} first={8} render={r => (
        <button key={r.ticker} type="button" className="side-row" onClick={() => onSelectTicker?.(r.ticker)}>
          <span className="side-name">{r.ticker}</span><span className="mono secondary">{shares(r.units)}</span>
        </button>
      )} />
    </section>
  );
}

// What to sell on one side and what to buy on the other. The amounts, prices
// and fees come from GET /api/portfolio/bridge-trades; this only adds them up.
// PortfolioPage makes the request, because its headline uses it too.
function BridgeTrades({ data, error, inCash, onSelectTicker }) {
  const [costs, setCosts] = useState(false);
  if (error) return <p className="note" role="alert">{error.message}</p>;
  if (!data) return <p className="note">Working out your trades…</p>;

  const trades = data.bridge.filter(b => b.action !== "HOLD" && b.units > 0 && b.price)
    .map(b => ({ ...b, value: b.units * b.price })).sort((a, b) => b.value - a.value);
  const sell = trades.filter(b => b.action === "SELL"), buy = trades.filter(b => b.action === "BUY");
  const orphans = data.bridge.filter(b => b.noSignal).map(b => b.ticker);
  const fee = k => sum(trades, t => t.costData?.[k] || 0);
  const fees = fee("broker") + fee("sebon") + fee("dp"), tax = fee("cgt");
  const taxKnown = sell.every(t => t.costData?.cgtIncluded !== false);

  return (<>
    {trades.length > 0 ? (
      <div className="columns sides">
        <Side title="Sell" rows={sell} empty="Nothing to sell." onSelectTicker={onSelectTicker} />
        <Side title="Buy" rows={buy} empty={inCash ? "Nothing to buy. The model is in cash." : "Nothing to buy."} onSelectTicker={onSelectTicker} />
      </div>
    ) : <p className="note">{data.hasPriceData ? "No trades needed." : "None of your stocks has a price right now, so there are no trades to show."}</p>}

    {trades.length > 0 && (
      <p className="calm-foot">
        <span>Trading costs about {rs(fees)}{!sell.length ? "" : taxKnown ? `, and tax on profits about ${rs(tax)}` : ", before tax on any profit"}.</span>
        <button type="button" className="link" aria-expanded={costs} onClick={() => setCosts(c => !c)}>{costs ? "Hide the costs" : "See the costs"}</button>
      </p>
    )}
    {costs && (
      <div style={{ marginTop: 16 }}>
        <Line wide name="Broker" text="0.24% to 0.36% of each trade, at least Rs. 10. This includes NEPSE's share." end={rs(fee("broker"))} />
        <Line wide name="SEBON" text="0.015% of each trade." end={rs(fee("sebon"))} />
        <Line wide name="DP charge" text="Rs. 25 for each trade." end={rs(fee("dp"))} />
        {sell.length > 0 && <Line wide name="Tax on profits" text={taxKnown ? "5% if you held for a year or less, 3.75% if longer." : "5% if you held for a year or less, 3.75% if longer. Add what you paid (WACC) to your file to work it out."} end={taxKnown ? rs(tax) : "—"} />}
        <p className="note">These are estimates. Check prices and fees with your broker before you trade.</p>
      </div>
    )}
    {orphans.length > 0 && <p className="note">The model doesn't cover {andList(orphans)}, so it lists {orphans.length === 1 ? "it" : "them"} to sell. Decide on {orphans.length === 1 ? "that one" : "those"} yourself.</p>}
    {data.missingFromPrices.length > 0 && <p className="note">No price was found for {andList(data.missingFromPrices)}, so {data.missingFromPrices.length === 1 ? "it is" : "they are"} left out.</p>}
  </>);
}

export { BridgeTrades, andList };
