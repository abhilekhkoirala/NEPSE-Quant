import { useMemo } from "react";
import { monthYear, shortDate } from "../../lib/format.js";
import { useScrub } from "../../lib/useScrub.js";
import { unit, smooth, linePath, closed } from "../../lib/ridges.js";
import { ScrubTip } from "./ScrubTip.jsx";

const W = 1000, H = 360;
const y = v => H - 24 - v * 175;

// One stock's price in front, and the stocks that move most like it behind.
function StockChart({ ticker, history, peers = [] }) {
  const n = history?.length || 0;
  const { index, left, handlers } = useScrub(n);
  const view = useMemo(() => {
    if (n < 2) return null;
    const price = unit(history.map(h => h.price));
    const behind = peers.filter(p => p.path?.length > 1).slice(0, 5);
    return {
      price, line: linePath(price, W, y), count: behind.length,
      ridges: behind.map((p, k) => linePath(smooth(unit(p.path), 2), W, v => 145 + k * 27 - v * 95)),
      ticks: [0, 1, 2, 3, 4, 5, 6].map(k => history[Math.round((k / 6) * (n - 1))].date),
    };
  }, [history, peers, n]);
  if (!view) return <p className="note">No price history is available for {ticker}.</p>;

  const fmt = v => v.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  return (
    <figure className="index-chart bleed">
      <div className="index-chart-plot" style={{ height: H }} role="img" {...handlers}
        aria-label={`Price of ${ticker} from ${shortDate(history[0].date, true)} to ${shortDate(history[n - 1].date, true)}, last at ${fmt(history[n - 1].price)} rupees`}>
        <svg aria-hidden="true" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
          {view.ridges.map((d, k) => (
            <g key={k}>
              <path d={closed(d, W, H)} fill="var(--bg)" />
              <path d={d} fill="none" stroke="var(--text)" strokeOpacity={0.18 + 0.05 * k} vectorEffect="non-scaling-stroke" />
            </g>
          ))}
          <path d={closed(view.line, W, H)} fill="var(--bg)" />
          <path d={view.line} fill="none" stroke="var(--text)" strokeWidth="2.2" vectorEffect="non-scaling-stroke" />
        </svg>
        <div className="art-dot" style={{ left: "calc(100% - 6px)", top: `${(y(view.price[n - 1]) / H) * 100}%` }} />
        {index != null && (
          <ScrubTip left={left} top={(y(view.price[index]) / H) * 100}>
            <strong>Rs. {fmt(history[index].price)}</strong>
            <span>{shortDate(history[index].date, true)}</span>
          </ScrubTip>
        )}
      </div>
      <div className="axis"><div className="bleed-pad">
        <div className="index-axis">{view.ticks.map((d, i) => <span key={i}>{monthYear(d)}</span>)}</div>
        <figcaption>
          The bright line is {ticker}.{view.count > 1 ? ` The faint ridges are the ${view.count} stocks in its sector that move most like it, each drawn to its own scale.`
            : view.count === 1 ? " The faint ridge is the stock in its sector that moves most like it." : ""}
        </figcaption>
      </div></div>
    </figure>
  );
}

export { StockChart };
