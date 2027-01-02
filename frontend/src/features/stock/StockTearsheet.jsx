import { useEffect, useState } from "react";
import { PageHeader } from "../../components/layout/PageHeader.jsx";
import { StockChart } from "../../components/charts/StockChart.jsx";
import { ClosestStocks } from "../../components/charts/ClosestStocks.jsx";
import { More } from "../../components/common/More.jsx";
import { Line, ShowMore } from "../../components/common/Lines.jsx";
import { Figures, FactorBars, weightText, changeText, peText, pbText, roeText, epsText } from "../../components/common/StockFigures.jsx";
import { shortDate, signedPct, safeUrl } from "../../lib/format.js";
import { describeFilings } from "../../lib/filings.js";
import signalsApi from "../../lib/api/signals.js";

const fmtPrice = v => (Number.isFinite(v) ? `Rs. ${v.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 })}` : "—");

function StockTearsheet({ ticker, onBack, onSelectTicker }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    signalsApi.getTearsheet(ticker)
      .then(res => { if (!cancelled) { setData(res); setLoading(false); } })
      .catch(err => { if (!cancelled) { setError(err.message || "Could not load this stock."); setLoading(false); } });
    return () => { cancelled = true; };
  }, [ticker]);

  if (loading) {
    return (
      <div>
        <button type="button" className="link" onClick={onBack} style={{ minHeight: 44 }}>
          Back
        </button>
        <p className="note">Loading {ticker}…</p>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div>
        <button type="button" className="link" onClick={onBack} style={{ minHeight: 44 }}>
          Back
        </button>
        <PageHeader title={ticker} subtitle={error || "This stock is not in the ranking."} />
      </div>
    );
  }

  const perf = data.performance || {}, sizing = data.sizing || {}, fund = data.fundamentals || {};
  const num = (v, unit = "") => (Number.isFinite(v) ? `${v.toFixed(1)}${unit}` : "—");
  const filings = describeFilings((data.filings || []).map(f => ({
    ...f, tickers: [data.ticker], catalyst_type: f.catalystType, catalyst_score: f.score,
    bonus_pct: f.bonusPct, cash_div_pct: f.cashDivPct, right_share_ratio: f.rightShareRatio,
  })));
  // The company's own announcements also arrive as news. Keep them once.
  const announced = new Set((data.filings || []).map(f => f.title.trim().toLowerCase()));
  const news = (data.recentNews || []).filter(n => !announced.has(n.title.trim().toLowerCase()));
  const apart = (data.diversifiers || []).slice(0, 3);
  const numbers = [
    ["Model weight now", "The share of its money the model has in this stock.", weightText(sizing.liveWeight)],
    ["When fully invested", "The share it would have if the model held no cash.", weightText(sizing.fullBullWeight)],
    ["Price to earnings", "Years of today's profit that the price equals.", peText(fund)],
    ["Price to book", "The price against what the company owns.", pbText(fund)],
    ["Return on equity", "A year's profit against the owners' money.", roeText(fund)],
    ["Earnings a share", "A year's profit for each share.", epsText(fund)],
    ["Swings in a year", "The size of its normal ups and downs.", num(sizing.volAnnPct, "%")],
    ["Follows the index", "At 1 it moves as much as the index does.", num(sizing.beta)],
  ];
  const link = (url, text) => (url ? <a className="link" style={{ color: "inherit" }} href={url} target="_blank" rel="noopener noreferrer">{text}</a> : text);

  return (
    <div>
      <button type="button" className="link" onClick={onBack} style={{ minHeight: 44 }}>Back</button>

      <PageHeader
        title={data.ticker}
        subtitle={`Ranked ${data.rank} of ${data.totalRanked}. ${data.sector}.`}
        right={<div className="stock-price">
          <div style={{ fontSize: 44, fontWeight: 200, lineHeight: 1.1 }}>{fmtPrice(data.price)}</div>
          <span className="secondary">{signedPct(perf.own20d * 100)} over 20 days{data.asOfDate ? `, to ${shortDate(data.asOfDate)}` : ""}</span>
        </div>}
      />

      <StockChart ticker={data.ticker} history={data.priceHistory} peers={data.competitors || []} />

      <div className="calm-section columns">
        {data.closest?.length > 1 && (
          <section>
            <h2 className="calm-title" style={{ marginBottom: 4 }}>Its closest stocks</h2>
            <p className="calm-about" style={{ margin: 0 }}>The {data.closest.length} actively traded stocks, in any sector, that move most like {data.ticker}. Nearer means more alike.</p>
            <ClosestStocks ticker={data.ticker} closest={data.closest} onSelectTicker={onSelectTicker} />
          </section>
        )}
        <section>
          <p className="calm-lead">{data.short}</p>
          <p className="calm-about">{data.risk.replace(/\.?$/, ".")}</p>
          {apart.length > 0 && (
            <p className="calm-about">For balance, it moves least like {apart.map((d, i) => (
              <span key={d.ticker}>{i === 0 ? "" : i === apart.length - 1 ? " and " : ", "}<button type="button" className="link" onClick={() => onSelectTicker?.(d.ticker)}>{d.ticker}</button></span>
            ))}.</p>
          )}
          <Figures items={[
            ["Price to earnings", peText(fund)], ["Return on equity", roeText(fund)],
            ["Price to book", pbText(fund)], ["Earnings a share", epsText(fund)],
            ["Model weight", weightText(sizing.liveWeight)], ["Over 60 days", changeText(perf.change60d)],
          ]} />
          {data.factors && <h2 className="calm-title">What drives it</h2>}
          <FactorBars factors={data.factors} />
        </section>
      </div>

      <section className="calm-section">
        <h2 className="calm-title">Company filings</h2>
        {filings.length === 0 ? <p className="note">None yet.</p> : (
          <ShowMore items={filings} first={4} render={f => {
            const src = data.filings.find(x => (x.id || x.title) === f.key || (x.summary || x.title) === f.full);
            return <Line wide key={f.key} name={src?.date ? shortDate(src.date, true) : "No date"} text={link(safeUrl(src?.sourceUrl), f.text)} />;
          }} />
        )}
      </section>

      {news.length > 0 && (
        <section className="calm-section">
          <h2 className="calm-title">In the news</h2>
          <ShowMore items={news} first={4} render={(n, i) => (
            <Line wide key={i} name={n.date ? shortDate(n.date, true) : "No date"} text={link(safeUrl(n.url), n.title)} end={n.source ? <span className="secondary source">{n.source}</span> : null} />
          )} />
        </section>
      )}

      <div className="calm-section" />
      <More title="The numbers">{numbers.map(([name, about, v]) => <Line wide key={name} name={name} text={about} end={v} />)}</More>
    </div>
  );
}

export { StockTearsheet };
