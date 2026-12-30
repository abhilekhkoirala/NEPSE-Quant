import { useState } from "react";
import { K, SP } from "../../components/common/theme.js";

const fmtPrice = p => (Number.isFinite(p) ? p.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : "—");
const fmtPct = v => (Number.isFinite(v) ? `${v >= 0 ? "+" : ""}${(v * 100).toFixed(1)}%` : "—");
const fmtWeight = w => (Number.isFinite(w) && w > 0 ? `${(w * 100).toFixed(1)}%` : "—");

const VIEWS = [
  { id: "leaders", label: "Top Leaders" },
  { id: "catchUp", label: "Peer Catch-Up" },
  { id: "catalysts", label: "Catalysts" },
  { id: "cautions", label: "Watch out" },
];

// Plain-English NEPSE stock picker on the Today page.
// Surfaces Top Leaders, Peer Catch-Up (healthy stocks in favored sectors whose
// correlated competitors pulled ahead), Catalysts, and Cautions — all from one
// unified model, styled in the plain text-led layout.
function StockPickerPanel({ picks, onSelectTicker }) {
  const [view, setView] = useState("leaders");
  if (!picks) return null;

  const counts = {
    leaders: picks.leaders?.length || 0,
    catchUp: picks.catchUp?.length || 0,
    catalysts: picks.catalysts?.length || 0,
    cautions: picks.cautions?.length || 0,
  };
  const rows = picks[view] || [];
  const gate = picks.marketGate;
  const isCatchUp = view === "catchUp";
  const isCaution = view === "cautions";

  return (
    <div>
      {gate?.inCashMode && (
        <p className="note" style={{ marginTop: 0, marginBottom: SP.md }}>
          {gate.note}
        </p>
      )}

      <div className="tabs" role="tablist" aria-label="Stock picker views">
        {VIEWS.map(v => (
          <button
            key={v.id}
            role="tab"
            aria-selected={view === v.id}
            className={`tab-item${view === v.id ? " active" : ""}`}
            onClick={() => setView(v.id)}
          >
            {v.label} <span className="mono muted" style={{ marginLeft: 4 }}>{counts[v.id]}</span>
          </button>
        ))}
      </div>

      {rows.length === 0 ? (
        <p className="note" style={{ marginTop: 0 }}>
          {isCatchUp
            ? "No healthy peer catch-up setups pass the sector and quality filters today."
            : view === "catalysts"
              ? "No ticker-tagged positive filings passed the liquidity filter today."
              : isCaution
                ? "No major filing warnings or sharp breakdowns flagged today."
                : "No stocks pass the current filters."}
        </p>
      ) : (
        <div className="pick-list">
          {rows.map(item => (
            <div key={`${view}-${item.ticker}`} className="pick-row">
              <div className="pick-head">
                <div className="pick-title">
                  <button
                    type="button"
                    className="ticker-btn"
                    onClick={() => onSelectTicker?.(item.ticker)}
                  >
                    {item.ticker}
                  </button>
                  <span className="secondary" style={{ fontSize: 13 }}>
                    {item.sector}
                    {item.sectorRank != null && (
                      <span className="muted"> · Sector #{item.sectorRank} ({fmtPct(item.sectorRet20d)})</span>
                    )}
                  </span>
                </div>
                <div className="pick-stats mono">
                  <span title="Latest close">Rs {fmtPrice(item.price)}</span>
                  <span
                    title="20-day return"
                    style={{ color: item.own20d == null ? K.textMuted : item.own20d >= 0 ? K.positive : K.negative }}
                  >
                    {fmtPct(item.own20d)}
                  </span>
                  {isCatchUp && item.catchUpGap != null && (
                    <span title="Gap behind correlated sector peers" style={{ color: K.accent }}>
                      Gap {fmtPct(item.catchUpGap)}
                    </span>
                  )}
                  {!isCaution && (
                    <span className="muted" title="Full-bull target allocation">
                      Target {fmtWeight(item.fullBullWeight)}
                    </span>
                  )}
                  <span className="muted" title="Overall model rank">#{item.rank}</span>
                </div>
              </div>

              <p className="pick-why">{item.why}</p>

              {isCatchUp && item.leadingPeers?.length > 0 && (
                <div className="pick-peers">
                  <span className="muted" style={{ fontSize: 12 }}>Peers ahead:</span>
                  {item.leadingPeers.map(p => (
                    <button
                      key={p.ticker}
                      type="button"
                      className="peer-chip mono"
                      onClick={() => onSelectTicker?.(p.ticker)}
                      title={`Correlation ${p.corr} · 20d return ${fmtPct(p.ret20d)}`}
                    >
                      {p.ticker} <span style={{ color: p.ret20d >= 0 ? K.positive : K.negative }}>{fmtPct(p.ret20d)}</span>
                    </button>
                  ))}
                </div>
              )}

              <div className="pick-foot">
                <span className="pick-risk" style={isCaution ? { color: K.negative } : undefined}>
                  {isCaution ? "Caution: " : "Watch: "}
                  {item.risk}
                </span>
                <button
                  type="button"
                  className="link"
                  style={{ fontSize: 13, flexShrink: 0 }}
                  onClick={() => onSelectTicker?.(item.ticker)}
                >
                  Open tearsheet
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export { StockPickerPanel };
