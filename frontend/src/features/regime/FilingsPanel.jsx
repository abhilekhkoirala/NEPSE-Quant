import { useState, useEffect, useCallback, useMemo } from "react";
import { K, SP, ROW } from "../../components/common/theme.js";
import { SL } from "../../components/layout/Panel.jsx";
import { shortDate, safeUrl } from "../../lib/format.js";
import filingsApi from "../../lib/api/filings.js";

const CATALYST_LABELS = {
  dividend: { text: "Dividend", tone: K.positive },
  bonus_share: { text: "Bonus", tone: K.positive },
  financial_report: { text: "Report", tone: K.positive },
  agm: { text: "AGM", tone: K.textSecondary },
  right_share_dilution: { text: "Right Share", tone: K.warning },
  lockin_expiry: { text: "Lock-in Expiry", tone: K.negative },
  red_flag: { text: "Red Flag", tone: K.negative },
  other: { text: "Notice", tone: K.textMuted },
};

const FILTERS = [
  { id: "all", label: "All", match: () => true },
  { id: "dividends", label: "Dividends & Bonus", match: t => t === "dividend" || t === "bonus_share" },
  { id: "risk", label: "Dilution & Risk", match: t => t === "right_share_dilution" || t === "lockin_expiry" || t === "red_flag" },
  { id: "reports", label: "Reports & AGM", match: t => t === "financial_report" || t === "agm" },
];

function FilingsPanel({ onSelectTicker, onRefreshed }) {
  const [data, setData] = useState(null);
  const [filter, setFilter] = useState("all");
  const [refreshing, setRefreshing] = useState(false);
  const [err, setErr] = useState(null);

  const load = useCallback(() => {
    filingsApi.getFilings()
      .then(res => { setData(res); setErr(null); })
      .catch(e => setErr(e.message));
  }, []);

  useEffect(() => { load(); }, [load]);

  const onRefresh = async () => {
    setRefreshing(true);
    setErr(null);
    try {
      await filingsApi.refresh();
      load();
      await onRefreshed?.();
    } catch (e) {
      setErr(e.message);
    } finally {
      setRefreshing(false);
    }
  };

  const nrb = data?.nrbMacro;
  const stanceCol = nrb?.stance === "accommodative" ? K.positive : nrb?.stance === "tightening" ? K.negative : K.text;
  const rawList = useMemo(() => data?.allCatalysts || data?.recentCatalysts || [], [data]);
  const activeFilter = FILTERS.find(f => f.id === filter) || FILTERS[0];
  const catalysts = useMemo(
    () => rawList.filter(c => activeFilter.match(c.catalyst_type)).slice(0, 14),
    [rawList, activeFilter]
  );
  const modeBadge = data?.extractor_mode?.startsWith("inkling-2")
    ? "Inkling-2"
    : "Rule-based parser";
  const extractedLabel = data?.extracted_at ? shortDate(data.extracted_at, true) : null;

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: SP.md, flexWrap: "wrap", gap: SP.sm }}>
        <SL style={{ marginBottom: 0 }}>NRB policy and company filings</SL>
        <div style={{ display: "flex", alignItems: "center", gap: SP.md }}>
          <span style={{ fontSize: 13, fontFamily: K.fontMono, color: K.textMuted }}>
            Read by <span style={{ color: K.textSecondary }}>{modeBadge}</span>
            {extractedLabel ? ` · ${extractedLabel}` : ""}
          </span>
          <button onClick={onRefresh} disabled={refreshing} className="btn btn-ghost" style={{ padding: "4px 10px", fontSize: 13, whiteSpace: "nowrap" }}>
            {refreshing ? "Extracting…" : "Refresh filings"}
          </button>
        </div>
      </div>

      {err && <div style={{ fontSize: 13, color: K.negative, marginBottom: SP.sm }}>{err}</div>}

      <div className="grid-responsive" style={{ display: "grid", gridTemplateColumns: "1fr 1.45fr", gap: SP.xl }}>
        {/* NRB Monetary Policy / Macro Card */}
        <div style={{ padding: "12px 0", borderTop: `1px solid ${K.border}` }}>
          <div style={{ fontSize: 13, color: K.textMuted, marginBottom: 6 }}>
            NRB policy
          </div>
          {nrb ? (
            <>
              <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginBottom: 6 }}>
                <span style={{ fontSize: 18, fontWeight: 600, color: stanceCol, textTransform: "capitalize" }}>
                  {nrb.stance}
                </span>
                <span style={{ fontSize: 13, fontFamily: K.fontMono, color: K.textSecondary }}>
                  Scale {(nrb.macro_exposure_scale * 100).toFixed(0)}% · Margin: {nrb.margin_lending_stance}
                </span>
              </div>
              <div style={{ fontSize: 13, color: K.textSecondary, lineHeight: 1.5, marginBottom: SP.sm }}>
                {nrb.summary}
              </div>
              {nrb.cited_signals?.length > 0 && (
                <ul style={{ margin: "0 0 8px 16px", padding: 0, fontSize: 13, color: K.textMuted, lineHeight: 1.5 }}>
                  {nrb.cited_signals.slice(0, 3).map((s, idx) => <li key={idx}>{s}</li>)}
                </ul>
              )}
              {safeUrl(nrb.source_url) && (
                <a href={safeUrl(nrb.source_url)} target="_blank" rel="noreferrer" style={{ fontSize: 13, color: K.textSecondary, textDecoration: "underline" }}>
                  Source PDF: {nrb.source_title || "NRB Official Document"} ({nrb.pages || "?"}p)
                </a>
              )}
            </>
          ) : (
            <div style={{ fontSize: 13, color: K.textMuted }}>
              No NRB monetary policy PDFs parsed yet — click Refresh filings to run Stage 1 extraction.
            </div>
          )}
        </div>

        {/* Recent NEPSE Corporate Filings & Catalysts */}
        <div style={{ minWidth: 0 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: SP.sm, flexWrap: "wrap", marginBottom: 6 }}>
            <span style={{ fontSize: 13, color: K.textMuted }}>
              Latest filings, {data?.ticker_count || 0} stocks tagged
            </span>
          </div>
          <div className="tabs" style={{ marginBottom: 10 }}>
            {FILTERS.map(f => (
              <button
                key={f.id}
                type="button"
                className={`tab-item${filter === f.id ? " active" : ""}`}
                onClick={() => setFilter(f.id)}
              >
                {f.label}
              </button>
            ))}
          </div>
          {catalysts.length > 0 ? (
            <div>
              {catalysts.map((c, idx) => {
                const badge = CATALYST_LABELS[c.catalyst_type] || CATALYST_LABELS.other;
                const url = safeUrl(c.source_url);
                const scoreStr = `${c.catalyst_score >= 0 ? "+" : ""}${(c.catalyst_score ?? 0).toFixed(2)}`;
                const tickers = c.tickers || [];
                return (
                  <div key={c.id || idx} style={{ ...ROW, padding: "7px 0", alignItems: "flex-start", gap: 10 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0, minWidth: 138, flexWrap: "wrap" }}>
                      {tickers.slice(0, 2).map(t => (
                        onSelectTicker ? (
                          <button key={t} type="button" className="ticker-btn" style={{ fontSize: 13 }} onClick={() => onSelectTicker(t)}>
                            {t}
                          </button>
                        ) : (
                          <span key={t} style={{ fontFamily: K.fontMono, fontWeight: 600, color: K.text, fontSize: 13 }}>{t}</span>
                        )
                      ))}
                      <span style={{ fontSize: 12, fontFamily: K.fontMono, color: badge.tone, border: `1px solid ${badge.tone}`, borderRadius: 4, padding: "1px 5px" }}>
                        {badge.text}
                      </span>
                    </div>
                    <div style={{ fontSize: 13, color: K.textSecondary, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {url ? (
                        <a href={url} target="_blank" rel="noreferrer" style={{ color: K.textSecondary, textDecoration: "none" }} title={c.summary}>
                          {c.summary}
                        </a>
                      ) : c.summary}
                    </div>
                    <span style={{ fontFamily: K.fontMono, fontSize: 13, flexShrink: 0, color: (c.catalyst_score ?? 0) >= 0 ? K.positive : K.negative }}>
                      {scoreStr}
                    </span>
                  </div>
                );
              })}
            </div>
          ) : (
            <div style={{ fontSize: 13, color: K.textMuted }}>
              No filings match this filter yet.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export { FilingsPanel };
