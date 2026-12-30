import { useState } from "react";
import { K } from "../../components/common/theme.js";

const fmtPrice = p => (Number.isFinite(p) ? p.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : "—");
const fmtPct = v => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v * 100).toFixed(1)}%` : "—");
const SHOWN = 6; // five on phones, see .pick-list in index.css

const VIEWS = [
  { id: "leaders", label: "Top Leaders", about: "The strongest stocks overall.", empty: "No stocks pass the current filters." },
  { id: "catchUp", label: "Peer Catch-Up", about: "Healthy stocks whose closest peers have already moved.", empty: "No healthy stock is trailing its peers today." },
  { id: "catalysts", label: "Catalysts", about: "A recent filing that helps shareholders.", empty: "No helpful filings on actively traded stocks today." },
  { id: "cautions", label: "Watch out", about: "A warning in the filings, or a sharp fall.", empty: "No warnings today." },
];

// The model's picks in four groups, one short reason each. The note about the
// market applies to every stock, so it is said once, above the groups.
function StockPickerPanel({ picks, onSelectTicker }) {
  const [view, setView] = useState("leaders");
  const [all, setAll] = useState(false);
  if (!picks) return null;

  const current = VIEWS.find(v => v.id === view);
  const rows = picks[view] || [];
  const gate = picks.marketGate;

  return (
    <div>
      {gate?.inCashMode && (
        <p className="note" style={{ margin: "0 0 12px" }}>
          {Number.isFinite(gate.pctVsMA) && `The index is ${Math.abs(gate.pctVsMA).toFixed(1)}% ${gate.pctVsMA < 0 ? "below" : "above"} its ${gate.trendMA}-day average${gate.pctVsMA < 0 ? ", so" : ", but the uptrend is not confirmed yet, so"} the model holds no shares. `}
          Treat these as a list to watch.
        </p>
      )}

      <div className="tabs" role="tablist" aria-label="Stock picker">
        {VIEWS.map(v => (
          <button key={v.id} role="tab" aria-selected={view === v.id} className={`tab-item${view === v.id ? " active" : ""}`}
            onClick={() => { setView(v.id); setAll(false); }}>
            {v.label} <span className="mono muted" style={{ fontSize: 13 }}>{picks[v.id]?.length || 0}</span>
          </button>
        ))}
      </div>
      <p className="note" style={{ margin: "0 0 2px", fontSize: 15 }}>{rows.length ? current.about : current.empty}</p>

      <div className={`pick-list${all ? " all" : ""}`}>
        {(all ? rows : rows.slice(0, SHOWN)).map(d => (
          <button type="button" key={`${view}-${d.ticker}`} className="pick-row" title={d.why} onClick={() => onSelectTicker?.(d.ticker)}>
            <span><strong>{d.ticker}</strong> <span className="secondary">{d.sector}</span></span>
            <span className="mono">{fmtPrice(d.price)}</span>
            <span className="pick-why">{d.short || d.why}</span>
            <span className="mono" style={{ color: d.own20d == null ? K.textMuted : d.own20d >= 0 ? K.positive : K.negative }}>{fmtPct(d.own20d)}</span>
            <span className="open">Open tearsheet</span>
          </button>
        ))}
      </div>

      {rows.length > 0 && (
        <p className="note" style={{ display: "flex", justifyContent: "space-between", gap: 16, flexWrap: "wrap" }}>
          <span>The percentage is each stock's move over 20 days.</span>
          {rows.length > 5 && (
            <button type="button" className={`link${rows.length <= SHOWN ? " phone-inline" : ""}`} onClick={() => setAll(a => !a)}>{all ? "Show fewer" : `Show all ${rows.length}`}</button>
          )}
        </p>
      )}
    </div>
  );
}

export { StockPickerPanel };
