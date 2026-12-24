import { useState, useEffect, useCallback } from "react";
import { K, SP, ROW } from "../../components/common/theme.js";
import { SL } from "../../components/layout/Panel.jsx";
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

function safeUrl(u) {
  return typeof u === "string" && /^https?:\/\//i.test(u) ? u : null;
}

function FilingsPanel() {
  const [data, setData] = useState(null);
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
    } catch (e) {
      setErr(e.message);
    } finally {
      setRefreshing(false);
    }
  };

  const nrb = data?.nrbMacro;
  const stanceCol = nrb?.stance === "accommodative" ? K.positive : nrb?.stance === "tightening" ? K.negative : K.warning;
  const catalysts = (data?.recentCatalysts || []).slice(0, 8);
  const modeBadge = data?.extractor_mode?.startsWith("inkling-2")
    ? `Inkling-2 (${data.inkling_model})`
    : "Deterministic Offline Parser (Inkling-2 Ready)";

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: SP.md, flexWrap: "wrap", gap: SP.sm }}>
        <SL style={{ marginBottom: 0 }}>NRB Macro &amp; NEPSE Filings Intelligence</SL>
        <div style={{ display: "flex", alignItems: "center", gap: SP.md }}>
          <span style={{ fontSize: 11, fontFamily: K.fontMono, color: K.textMuted }}>
            Engine: <span style={{ color: K.textSecondary }}>{modeBadge}</span>
          </span>
          <button onClick={onRefresh} disabled={refreshing} className="btn btn-ghost" style={{ padding: "4px 10px", fontSize: 12 }}>
            {refreshing ? "Extracting…" : "Refresh Filings"}
          </button>
        </div>
      </div>

      {err && <div style={{ fontSize: 12, color: K.negative, marginBottom: SP.sm }}>{err}</div>}

      <div className="grid-responsive" style={{ display: "grid", gridTemplateColumns: "1fr 1.45fr", gap: SP.xl }}>
        {/* NRB Monetary Policy / Macro Card */}
        <div style={{ padding: "12px 14px", border: `1px solid ${K.border}`, borderRadius: 6 }}>
          <div style={{ fontSize: 11, color: K.textMuted, textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 6 }}>
            Nepal Rastra Bank Monetary Policy
          </div>
          {nrb ? (
            <>
              <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginBottom: 6 }}>
                <span style={{ fontSize: 18, fontWeight: 600, color: stanceCol, textTransform: "uppercase", fontFamily: K.fontMono }}>
                  {nrb.stance}
                </span>
                <span style={{ fontSize: 12, fontFamily: K.fontMono, color: K.textSecondary }}>
                  Scale {(nrb.macro_exposure_scale * 100).toFixed(0)}% · Margin: {nrb.margin_lending_stance}
                </span>
              </div>
              <div style={{ fontSize: 12, color: K.textSecondary, lineHeight: 1.5, marginBottom: SP.sm }}>
                {nrb.summary}
              </div>
              {nrb.cited_signals?.length > 0 && (
                <ul style={{ margin: "0 0 8px 16px", padding: 0, fontSize: 11, color: K.textMuted, lineHeight: 1.5 }}>
                  {nrb.cited_signals.slice(0, 3).map((s, idx) => <li key={idx}>{s}</li>)}
                </ul>
              )}
              {safeUrl(nrb.source_url) && (
                <a href={safeUrl(nrb.source_url)} target="_blank" rel="noreferrer" style={{ fontSize: 11, color: K.textSecondary, textDecoration: "underline" }}>
                  Source PDF: {nrb.source_title || "NRB Official Document"} ({nrb.pages || "?"}p)
                </a>
              )}
            </>
          ) : (
            <div style={{ fontSize: 12, color: K.textMuted }}>
              No NRB monetary policy PDFs parsed yet — click Refresh Filings to run Stage 1 extraction.
            </div>
          )}
        </div>

        {/* Recent NEPSE Corporate Filings & Catalysts */}
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 11, color: K.textMuted, textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 6 }}>
            Live Corporate Catalysts ({data?.ticker_count || 0} tagged equities · Live-Only Overlay)
          </div>
          {catalysts.length > 0 ? (
            <div>
              {catalysts.map((c, idx) => {
                const badge = CATALYST_LABELS[c.catalyst_type] || CATALYST_LABELS.other;
                const url = safeUrl(c.source_url);
                const scoreStr = `${c.catalyst_score >= 0 ? "+" : ""}${c.catalyst_score.toFixed(2)}`;
                return (
                  <div key={idx} style={{ ...ROW, padding: "7px 0", alignItems: "flex-start", gap: 10 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0, minWidth: 130 }}>
                      <span style={{ fontFamily: K.fontMono, fontWeight: 600, color: K.text, fontSize: 12 }}>
                        {(c.tickers || []).join(",")}
                      </span>
                      <span style={{ fontSize: 10, fontFamily: K.fontMono, color: badge.tone, border: `1px solid ${badge.tone}`, borderRadius: 4, padding: "1px 5px" }}>
                        {badge.text}
                      </span>
                    </div>
                    <div style={{ fontSize: 12, color: K.textSecondary, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {url ? (
                        <a href={url} target="_blank" rel="noreferrer" style={{ color: K.textSecondary, textDecoration: "none" }} title={c.summary}>
                          {c.summary}
                        </a>
                      ) : c.summary}
                    </div>
                    <span style={{ fontFamily: K.fontMono, fontSize: 11, flexShrink: 0, color: c.catalyst_score >= 0 ? K.positive : K.negative }}>
                      {scoreStr}
                    </span>
                  </div>
                );
              })}
            </div>
          ) : (
            <div style={{ fontSize: 12, color: K.textMuted }}>
              No ticker-tagged corporate notices loaded yet.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export { FilingsPanel };
