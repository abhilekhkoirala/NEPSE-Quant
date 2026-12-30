import { useState, useEffect, useCallback } from "react";
import { K, SP, RADIUS } from "../../components/common/theme.js";
import { Panel, SL } from "../../components/layout/Panel.jsx";
import { PageHeader } from "../../components/layout/PageHeader.jsx";
import { IssueTimeline } from "../../components/charts/IssueTimeline.jsx";
import { shortDate } from "../../lib/format.js";
import { parseIssueDate } from "../../lib/issueDates.js";
import { STATUS_COLORS, STATUS_LABELS, normalizeStatus, stripHtml } from "./constants.js";
import iposApi from "../../lib/api/ipos.js";

const titleCase = (s) => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
// The scraped units field arrives as a plain digit string from one
// source and comma-grouped from another (e.g. "7,260,000") — Number()
// silently returns NaN on the latter unless commas are stripped first.
const parseUnits = (raw) => {
  if (raw == null || raw === "") return null;
  const n = Number(String(raw).replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
};
const STATUS_ORDER = { open: 0, upcoming: 1, approved: 1, allotment: 2, closed: 3, unknown: 4 };

// The IPO score (sector alignment + regime + timing + issue type) used to
// be computed client-side via scoreIPO() on every render. GET /api/ipos
// now returns each listing already scored — see
// backend/src/quant/ipoScoring.js and backend/src/api/ipos.js. The
// static-fallback dataset (IPO_STATIC_DATA) also moved server-side
// (backend/src/data/ipoDefaults.js) and is what the API itself falls
// back to when ipo_data.json is missing or empty, so this component no
// longer needs its own copy or its own "static vs live" fetch fallback
// logic — it just displays whatever the API returns and whether the
// server reports having scraped data.
function IPOTab({ result }) {
  const [ipos, setIpos] = useState([]);
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState(null); // GET /api/ipos/status
  const [refreshing, setRefreshing] = useState(false);
  const [filter, setFilter] = useState("all");
  const [selected, setSelected] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [{ items }, st] = await Promise.all([iposApi.getIpos(), iposApi.getStatus()]);
      setIpos(items);
      setStatus(st);
    } catch {
      setIpos([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  async function handleRefresh() {
    setRefreshing(true);
    try {
      await iposApi.scrape();
      await load();
    } catch {
      try { await iposApi.refresh(); await load(); } catch { /* ignore */ }
    } finally {
      setRefreshing(false);
    }
  }

  const dataSource = status?.exists ? "live" : "static";
  const scrapeTime = status?.scrapeTime ?? null;
  const minAdYear = new Date().getFullYear() - 1;

  const scored = ipos
    .map(ipo => ({ ...ipo, statusKey: normalizeStatus(ipo.status) }))
    .filter(ipo => {
      // Dynamically keep undated/BS-calendar entries and AD dates from the
      // rolling window [currentYear - 1 .. ∞) so stale closed IPOs age out automatically.
      const raw = stripHtml(ipo.open_date || ipo.openDate || ipo.approval_date_ad || "");
      const year = raw.match(/\b(20\d{2})\b/);
      if (!year) return true;
      const y = Number(year[1]);
      // BS years (e.g. 2082, 2083) exceed 2050 — keep them; filter AD years by rolling minAdYear
      return y > 2050 || y >= minAdYear;
    })
    .sort((a, b) => {
      const so = (STATUS_ORDER[a.statusKey] ?? 5) - (STATUS_ORDER[b.statusKey] ?? 5);
      return so !== 0 ? so : b.score.total - a.score.total;
    });

  const filtered = filter === "all" ? scored : scored.filter(ipo => ipo.statusKey === filter);
  const regime = result?.lastRegime || "calm";

  const selKey = (ipo) => ipo.symbol || ipo.company || String(ipo.id);

  // Dates decide what is open. The status text in the feed is often blank.
  const DAY = 86400000;
  const now = new Date();
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const dated = scored.map(i => ({
    key: selKey(i), name: i.company || i.symbol, label: i.symbol || String(i.company || "").split(" ")[0], score: i.score.total,
    open: parseIssueDate(i.open_date || i.openDate), close: parseIssueDate(i.close_date || i.closeDate),
  })).filter(i => i.open && i.close && i.close >= i.open && +i.close >= today && +i.open < today + 60 * DAY).sort((a, b) => a.open - b.open).slice(0, 8);
  const openNow = dated.filter(i => +i.open <= today).sort((a, b) => a.close - b.close);
  const next = dated.find(i => +i.open > today);
  const iso = d => d.toISOString().slice(0, 10);
  const title = loading ? "Looking for issues." : openNow.length === 0 ? "Nothing open today."
    : openNow.length === 1 ? `${openNow[0].label} is open.` : `${openNow.length} issues are open.`;
  const subtitle = loading ? "Reading the latest list." : [
    openNow[0] && `${openNow[0].name} closes on ${shortDate(iso(openNow[0].close))}.`,
    next && `${next.name} opens on ${shortDate(iso(next.open))}, with a score of ${next.score}.`,
    !openNow[0] && !next && "No upcoming issue has a date yet.",
  ].filter(Boolean).join(" ");

  const sel = selected ? scored.find(i => selKey(i) === selected) : null;

  return (
    <div>
      <PageHeader title={title} subtitle={subtitle}
        right={<button onClick={handleRefresh} disabled={refreshing || loading} className="btn btn-lg">{refreshing ? "Refreshing…" : "Refresh"}</button>} />
      {dated.length > 0 && <IssueTimeline issues={dated} today={today} />}

      <hr className="divider" />

      <div className="grid-responsive" style={{ display: "grid", gridTemplateColumns: sel ? "1fr 340px" : "1fr", gap: SP.xl, alignItems: "start" }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ display: "flex", gap: SP.sm, marginBottom: SP.md, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}>
            <SL style={{ marginBottom: 0 }} right={`${filtered.length} issue${filtered.length === 1 ? "" : "s"}`}>All issues</SL>
            <div className="segments">
              {["all", "open", "upcoming", "approved", "allotment", "closed"].map((f, i, arr) => (
                <button key={f} onClick={() => setFilter(f)} className={`btn-segment${filter === f ? " active" : ""}`} style={{ borderRadius: i === 0 ? "6px 0 0 6px" : i === arr.length - 1 ? "0 6px 6px 0" : 0, marginLeft: i > 0 ? -1 : 0 }}>
                  {f === "all" ? "All" : STATUS_LABELS[f]}
                </button>
              ))}
            </div>
          </div>

          {loading ? (
            <div style={{ padding: SP.xxl, textAlign: "center", color: K.textSecondary, fontSize: 14 }}>Loading IPO data…</div>
          ) : filtered.length === 0 ? (
            <div style={{ padding: SP.xxl, textAlign: "center", color: K.textSecondary, fontSize: 14 }}>No IPOs match this filter.</div>
          ) : (
            <div className="data-table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Company</th>
                    <th className="num" data-align="right">Units</th>
                    <th>Opening</th>
                    <th>Closing</th>
                    <th>Issue Manager</th>
                    <th>Status</th>
                    <th className="num" data-align="right">Score</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map(ipo => {
                    const sc = ipo.score;
                    const scColor = sc.total >= 45 ? K.text : K.textSecondary;
                    const ipoKey = selKey(ipo);
                    const isSelected = selected === ipoKey;
                    return (
                      <tr key={ipoKey} className={`clickable${isSelected ? " selected" : ""}`} onClick={() => setSelected(isSelected ? null : ipoKey)}>
                        <td>
                          <div style={{ color: K.text, fontFamily: K.fontMono, fontWeight: 600, fontSize: 14 }}>{ipo.symbol || ipo.company?.split(" ")[0] || "—"}</div>
                          <div style={{ color: K.textMuted, fontSize: 13, marginTop: 2, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: 220 }}>{ipo.company}</div>
                        </td>
                        <td className="num" data-align="right" style={{ color: K.textSecondary }}>{parseUnits(ipo.units)?.toLocaleString() ?? (ipo.publicShares ? ipo.publicShares.toLocaleString() : "—")}</td>
                        <td style={{ color: K.textSecondary, fontSize: 13 }}>{stripHtml(ipo.open_date || ipo.openDate) || "—"}</td>
                        <td style={{ color: K.textSecondary, fontSize: 13 }}>{stripHtml(ipo.close_date || ipo.closeDate) || "—"}</td>
                        <td style={{ color: K.text, fontSize: 13, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: 150 }}>{ipo.issue_manager || ipo.issueManager || "—"}</td>
                        <td>
                          <span style={{ fontSize: 13, padding: "2px 8px", background: `${STATUS_COLORS[ipo.statusKey]}1A`, border: `1px solid ${STATUS_COLORS[ipo.statusKey]}4D`, color: STATUS_COLORS[ipo.statusKey], borderRadius: RADIUS.sm }}>
                            {STATUS_LABELS[ipo.statusKey]}
                            {ipo.subscribed != null && ipo.statusKey !== "upcoming" ? <span style={{ marginLeft: 4 }}>{ipo.subscribed}×</span> : null}
                          </span>
                        </td>
                        <td className="num" data-align="right" style={{ color: scColor, fontWeight: 600 }}>{sc.total}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {sel && (
          <div style={{ display: "flex", flexDirection: "column", gap: SP.lg }}>
            <div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: SP.md }}>
                <div>
                  <div style={{ fontSize: 16, color: K.text, fontFamily: K.fontMono, fontWeight: 600, lineHeight: 1.4 }}>{sel.symbol || sel.company}</div>
                  {sel.symbol && <div style={{ fontSize: 13, color: K.textMuted, marginTop: 3 }}>{sel.company}</div>}
                </div>
                <button onClick={() => setSelected(null)} style={{ background: "none", border: "none", color: K.textMuted, cursor: "pointer", fontSize: 16 }}>✕</button>
              </div>
              {[
                { label: "Sector", value: sel.sector },
                { label: "Type", value: sel.type || "IPO" },
                { label: "Issue Price", value: sel.issuePrice ? `Rs. ${sel.issuePrice}` : sel.issue_price ? `Rs. ${sel.issue_price}` : (sel.price ? `Rs. ${sel.price}` : "—") },
                { label: "Units", value: parseUnits(sel.units)?.toLocaleString() ?? (sel.publicShares ? sel.publicShares.toLocaleString() : "—") },
                { label: "Opening Date", value: stripHtml(sel.open_date || sel.openDate) || "—" },
                { label: "Closing Date", value: stripHtml(sel.close_date || sel.closeDate) || "—" },
                { label: "Issue Manager", value: sel.issue_manager || sel.issueManager || "—" },
                { label: "Status", value: STATUS_LABELS[sel.statusKey] },
                { label: "Subscribed", value: sel.subscribed != null ? `${sel.subscribed}×` : "—" },
              ].filter(r => r.value && r.value !== "—" || ["Status", "Units"].includes(r.label)).map(r => (
                <div key={r.label} style={{ display: "flex", justifyContent: "space-between", fontSize: 14, padding: `${SP.xs + 1}px 0`, borderBottom: `1px solid ${K.border}` }}>
                  <span style={{ color: K.textSecondary }}>{r.label}</span>
                  <span style={{ color: K.text }}>{r.value}</span>
                </div>
              ))}
            </div>

            <div>
              <SL>Score</SL>
              {(() => {
                const sc = sel.score;
                const scColor = sc.total >= 45 ? K.text : K.textSecondary;
                return (
                  <>
                    <div style={{ marginBottom: SP.lg }}>
                      <span style={{ fontSize: 26, color: scColor, fontFamily: K.fontMono, fontWeight: 600 }}>{sc.total}</span>
                      <span style={{ fontSize: 13, color: K.textMuted, marginLeft: 6 }}>/ 100</span>
                    </div>
                    {[
                      { label: "Sector Alignment", val: sc.sectorScore, max: 40, note: "Avg signal of listed peers" },
                      { label: "Market Regime", val: sc.regScore, max: 30, note: titleCase(regime) },
                      { label: "Timing / Status", val: sc.statScore, max: 20, note: STATUS_LABELS[sel.statusKey] },
                      { label: "Issue Type", val: sc.typeScore, max: 10, note: sel.type },
                    ].map(s => (
                      <div key={s.label} style={{ marginBottom: SP.md }}>
                        <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
                          <span style={{ fontSize: 13, color: K.textSecondary }}>{s.label}</span>
                          <span style={{ fontSize: 13, color: scColor, fontFamily: K.fontMono }}>{s.val} / {s.max}</span>
                        </div>
                        <div style={{ height: 4, background: K.surfaceElevated, borderRadius: 2, overflow: "hidden" }}>
                          <div style={{ height: "100%", width: `${(s.val / s.max) * 100}%`, background: K.accent, borderRadius: 2 }} />
                        </div>
                        <div style={{ fontSize: 13, color: K.textMuted, marginTop: 2 }}>{s.note}</div>
                      </div>
                    ))}
                    {result?.signalData && (() => {
                      const peers = result.signalData.filter(d => d.sector === sel.sector).slice(0, 5);
                      if (peers.length === 0) return null;
                      return (
                        <div style={{ marginTop: SP.md, borderTop: `1px solid ${K.border}`, paddingTop: SP.md }}>
                          <SL style={{ marginBottom: SP.sm }}>Listed Peers · {sel.sector}</SL>
                          {peers.map(p => (
                            <div key={p.ticker} style={{ display: "flex", justifyContent: "space-between", fontSize: 13, padding: "4px 0" }}>
                              <span style={{ color: K.text, fontFamily: K.fontMono, fontWeight: 600 }}>{p.ticker}</span>
                              <span style={{ color: p.signal > 0 ? K.positive : K.negative, fontFamily: K.fontMono }}>{p.signal > 0 ? "+" : ""}{p.signal.toFixed(4)}</span>
                            </div>
                          ))}
                        </div>
                      );
                    })()}
                  </>
                );
              })()}
            </div>

            <div style={{ fontSize: 13, color: K.textSecondary, lineHeight: 1.7, padding: `${SP.md}px`, background: K.surfaceElevated, border: `1px solid ${K.border}`, borderRadius: RADIUS.sm }}>
              <div style={{ color: K.warning, fontWeight: 600, marginBottom: SP.xs, fontSize: 13 }}>Disclaimer</div>
              Scores are derived from market regime, sector signal momentum of already-listed peers, and issue type — not the IPO company's fundamentals, financials, or promoter quality. Review the prospectus from SEBON before applying.
            </div>
          </div>
        )}
      </div>

      {!sel && (
        <div style={{ marginTop: SP.xl, fontSize: 15, color: K.textSecondary, lineHeight: 1.6, maxWidth: 760 }}>
          <SL>How scores work</SL>
          A score out of 100 adds up four things: how strong listed stocks in the same sector are (40), the market regime (30), whether the issue is open or coming (20), and the type of issue (10). It says nothing about the company itself, so read the prospectus. Select an issue to see its breakdown.
          <p className="note" style={{ fontSize: 13 }}>{dataSource === "live" ? `List last updated ${scrapeTime ? new Date(scrapeTime).toLocaleString() : "at an unknown time"}.` : "This is example data. Run scrape_ipo.py for the real list."}</p>
        </div>
      )}
    </div>
  );
}

export { IPOTab };
