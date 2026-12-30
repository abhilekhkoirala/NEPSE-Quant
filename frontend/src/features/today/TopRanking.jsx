import { moveText } from "../../lib/ranking.js";

const price1 = p => p ? p.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : "—";

// Twelve stocks in three columns. The stylesheet cuts this to five on phones.
function TopRanking({ rows, topN, onSelectTicker }) {
  return (
    <div className="three-up rank-cols">
      {[0, 4, 8].map(s => (
        <div key={s}>
          {rows.slice(s, s + 4).map(d => (
            <div className="rank-row" key={d.ticker}>
              <span className="mono muted">{d.rank}</span>
              <span>
                {onSelectTicker ? (
                  <button type="button" className="ticker-btn" onClick={() => onSelectTicker(d.ticker)}>{d.ticker}</button>
                ) : (
                  <strong>{d.ticker}</strong>
                )}{" "}
                <span className="secondary">{moveText(d, topN)}</span>
              </span>
              <span className="mono right">{price1(d.price)}</span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

export { TopRanking };
