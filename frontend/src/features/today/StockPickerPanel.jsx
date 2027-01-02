import { useState } from "react";

const fmtPrice = p => (Number.isFinite(p) ? p.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : "—");
const SHOWN = 5;

const VIEWS = [
  { id: "leaders", label: "Top Leaders", about: "The strongest stocks overall.", empty: "No stocks pass the current filters." },
  { id: "catchUp", label: "Peer Catch-Up", about: "Healthy stocks whose closest peers have already moved.", empty: "No healthy stock is trailing its peers today." },
  { id: "catalysts", label: "Catalysts", about: "A recent filing that helps shareholders.", empty: "No helpful filings on actively traded stocks today." },
  { id: "cautions", label: "Watch out", about: "A warning in the filings, or a sharp fall.", empty: "No warnings today." },
];

// The model's picks in four groups: one line and one short reason each. The
// whole line opens the stock, where its sector, move and full reasons are.
function StockPickerPanel({ picks, total, onSelectTicker, onSeeAll }) {
  const [view, setView] = useState("leaders");
  const [all, setAll] = useState(false);

  const current = VIEWS.find(v => v.id === view);
  const rows = picks[view] || [];
  const about = !rows.length ? current.empty
    : picks.marketGate?.inCashMode && view !== "cautions" ? `${current.about} The model holds no shares now, so treat these as a list to watch.`
      : picks.marketGate?.trendState === "bear" && view !== "cautions" ? `${current.about} The model has only ${picks.marketGate.investedPct}% in shares now, so go slowly.`
        : current.about;

  return (
    <section aria-label="Stock picker">
      <div className="tabs" role="tablist" aria-label="Stock picker">
        {VIEWS.map(v => (
          <button key={v.id} role="tab" aria-selected={view === v.id} className={`tab-item${view === v.id ? " active" : ""}`}
            onClick={() => { setView(v.id); setAll(false); }}>{v.label}</button>
        ))}
      </div>
      <p className="calm-about">{about}</p>

      <div className="calm-list">
        {(all ? rows : rows.slice(0, SHOWN)).map(d => (
          <button type="button" key={`${view}-${d.ticker}`} className="calm-row pick-row" title={d.why} onClick={() => onSelectTicker?.(d.ticker)}>
            <span className="calm-name">{d.ticker}</span>
            <span className="calm-text">{d.short || d.why}</span>
            <span className="mono calm-end">{fmtPrice(d.price)}</span>
          </button>
        ))}
      </div>

      <p className="calm-foot">
        {rows.length > SHOWN && <button type="button" className="link" onClick={() => setAll(a => !a)}>{all ? "Show fewer" : `Show ${rows.length - SHOWN} more`}</button>}
        <button type="button" className="link" onClick={onSeeAll}>All {total} stocks</button>
      </p>
    </section>
  );
}

export { StockPickerPanel };
