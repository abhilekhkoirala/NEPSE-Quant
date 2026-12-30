import { useEffect, useState } from "react";
import { LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer } from "recharts";
import { K, SP, ROW } from "../../components/common/theme.js";
import { PageHeader } from "../../components/layout/PageHeader.jsx";
import { SL } from "../../components/layout/Panel.jsx";
import { MetricRow } from "../../components/common/MetricCard.jsx";
import { RangeTooltip } from "../../components/charts/RangeTooltip.jsx";
import { monthYear, shortDate, safeUrl } from "../../lib/format.js";
import signalsApi from "../../lib/api/signals.js";

const FACTORS = [
  ["near52w", "Near 52-week high"],
  ["lowVol", "Low volatility"],
  ["sectorMom", "Sector momentum"],
  ["topo", "Topology"],
];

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

const fmtPct = v => (Number.isFinite(v) ? `${v >= 0 ? "+" : ""}${(v * 100).toFixed(1)}%` : "—");
const fmtPrice = v => (Number.isFinite(v) ? `Rs ${v.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 })}` : "—");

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
      .catch(err => { if (!cancelled) { setError(err.message || "Could not load stock tearsheet."); setLoading(false); } });
    return () => { cancelled = true; };
  }, [ticker]);

  if (loading) {
    return (
      <div>
        <button type="button" className="link" onClick={onBack} style={{ marginBottom: SP.lg, fontSize: 14 }}>
          ← Back
        </button>
        <p className="note">Loading {ticker} tearsheet…</p>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div>
        <button type="button" className="link" onClick={onBack} style={{ marginBottom: SP.lg, fontSize: 14 }}>
          ← Back
        </button>
        <PageHeader title={ticker} subtitle={error || "Stock not found in the active ranked universe."} />
      </div>
    );
  }

  const perf = data.performance || {};
  const sizing = data.sizing || {};
  const fund = data.fundamentals || {};
  const ov = data.overlays || {};
  const factors = data.factors || {};
  const maxF = Math.max(...FACTORS.map(([k]) => Math.abs(factors[k] ?? 0)), 1e-6);

  const subtitleParts = [
    data.sector,
    `Rank #${data.rank} of ${data.totalRanked}`,
    data.setup,
    data.sectorRank != null ? `Sector #${data.sectorRank} (${fmtPct(data.sectorRet20d)} in 20d)` : null,
  ].filter(Boolean);

  const headline = [
    { label: "Last price", value: fmtPrice(data.price) },
    { label: "20-day return", value: fmtPct(perf.own20d), tone: perf.own20d > 0 ? "positive" : perf.own20d < 0 ? "negative" : "neutral" },
    { label: "Sector peers (20d)", value: fmtPct(perf.peerAvg20d), tone: perf.peerAvg20d > 0 ? "positive" : perf.peerAvg20d < 0 ? "negative" : "neutral" },
    { label: "Full-bull target", value: sizing.fullBullWeight > 0 ? `${(sizing.fullBullWeight * 100).toFixed(1)}%` : "0.0%" },
  ];

  return (
    <div>
      <button type="button" className="link" onClick={onBack} style={{ marginBottom: SP.md, fontSize: 14 }}>
        ← Back
      </button>

      <PageHeader
        title={data.ticker}
        subtitle={subtitleParts.join(" · ")}
        right={data.asOfDate ? <span className="mono muted" style={{ fontSize: 13 }}>As of {shortDate(data.asOfDate, true)}</span> : null}
      />

      <MetricRow columns={4} items={headline} />

      <div className="grid-responsive" style={{ display: "grid", gridTemplateColumns: "1.2fr 1fr", gap: SP.xl, marginTop: SP.xl }}>
        <div style={{ borderTop: `1px solid ${K.border}`, paddingTop: SP.md }}>
          <div className="section-eyebrow" style={{ marginBottom: 6 }}>Why it stands out</div>
          <p style={{ margin: 0, fontSize: 15, color: K.text, lineHeight: 1.6 }}>{data.why}</p>
        </div>
        <div style={{ borderTop: `1px solid ${K.border}`, paddingTop: SP.md }}>
          <div className="section-eyebrow" style={{ marginBottom: 6 }}>What to watch out for</div>
          <p style={{ margin: 0, fontSize: 15, color: K.textSecondary, lineHeight: 1.6 }}>{data.risk}</p>
        </div>
      </div>

      {data.priceHistory?.length > 1 && (
        <>
          <hr className="divider" />
          <SL right={`Last ${data.priceHistory.length} sessions`}>Price history</SL>
          <ResponsiveContainer width="100%" height={240}>
            <LineChart data={data.priceHistory} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
              <XAxis
                dataKey="date"
                tickFormatter={v => (v ? monthYear(v) : "")}
                minTickGap={48}
                stroke={K.border}
                tick={{ fontSize: 13, fill: K.textMuted, fontFamily: K.fontUI }}
              />
              <YAxis
                stroke={K.border}
                tick={{ fontSize: 13, fill: K.textMuted, fontFamily: K.fontUI }}
                domain={["auto", "auto"]}
                width={54}
              />
              <Tooltip
                content={
                  <RangeTooltip
                    format={v => `Rs ${v.toFixed(1)}`}
                    series={[{ key: "price", label: data.ticker }]}
                  />
                }
              />
              <Line type="monotone" dataKey="price" stroke={K.text} strokeWidth={2} dot={false} name={data.ticker} />
            </LineChart>
          </ResponsiveContainer>
        </>
      )}

      <hr className="divider" />
      <div className="grid-responsive" style={{ display: "grid", gridTemplateColumns: "1.2fr 1fr", gap: SP.huge }}>
        <div>
          <SL right="Same-sector correlated peers">Competitors &amp; peer catch-up</SL>
          {data.competitors?.length > 0 ? (
            <div className="data-table-scroll">
              <table className="data-table" style={{ minWidth: 380 }}>
                <thead>
                  <tr>
                    <th>Peer</th>
                    <th className="num" data-align="right">Corr</th>
                    <th className="num" data-align="right">20d</th>
                    <th className="num" data-align="right">60d</th>
                    <th className="num" data-align="right">Rank</th>
                  </tr>
                </thead>
                <tbody>
                  {data.competitors.map(p => (
                    <tr key={p.ticker} className="clickable" onClick={() => onSelectTicker?.(p.ticker)}>
                      <td>
                        <button type="button" className="ticker-btn" onClick={e => { e.stopPropagation(); onSelectTicker?.(p.ticker); }}>
                          {p.ticker}
                        </button>
                      </td>
                      <td className="num" data-align="right" style={{ color: K.textSecondary }}>{p.corr.toFixed(2)}</td>
                      <td className="num" data-align="right" style={{ color: p.ret20d >= 0 ? K.positive : K.negative }}>{fmtPct(p.ret20d)}</td>
                      <td className="num" data-align="right" style={{ color: p.ret60d == null ? K.textMuted : p.ret60d >= 0 ? K.positive : K.negative }}>{fmtPct(p.ret60d)}</td>
                      <td className="num" data-align="right" style={{ color: K.textMuted }}>{p.rank != null ? `#${p.rank}` : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="note" style={{ marginTop: 0 }}>Not enough correlated liquid peers in {data.sector}.</p>
          )}
        </div>

        <div>
          <SL right="Lowest-correlated liquid stocks">Diversifiers</SL>
          {data.diversifiers?.length > 0 ? (
            <div>
              {data.diversifiers.map(d => (
                <div key={d.ticker} style={ROW}>
                  <span>
                    <button type="button" className="ticker-btn" onClick={() => onSelectTicker?.(d.ticker)}>
                      {d.ticker}
                    </button>{" "}
                    <span className="muted" style={{ fontSize: 13 }}>{d.sector}</span>
                  </span>
                  <span className="mono secondary" style={{ fontSize: 13 }}>
                    corr {d.corr.toFixed(2)} {d.rank != null ? `· #${d.rank}` : ""}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="note" style={{ marginTop: 0 }}>No diversification pairs available.</p>
          )}
        </div>
      </div>

      <hr className="divider" />
      <div className="grid-responsive" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: SP.huge }}>
        <div>
          <SL right={`Signal ${data.signal >= 0 ? "+" : ""}${data.signal.toFixed(2)}`}>What drives the score</SL>
          <div className="factor-bars">
            {FACTORS.map(([k, label]) => {
              const v = factors[k] ?? 0;
              const w = (Math.abs(v) / maxF) * 50;
              return (
                <div key={k} className="factor-row">
                  <span>{label}</span>
                  <span className="factor-track">
                    <span style={{ left: v >= 0 ? "50%" : `${50 - w}%`, width: `${w}%`, background: v >= 0 ? K.accent : K.textMuted }} />
                  </span>
                  <span className="mono right">{v >= 0 ? "+" : ""}{v.toFixed(2)}</span>
                </div>
              );
            })}
          </div>
          <div style={{ marginTop: SP.md, fontSize: 13, color: K.textSecondary, display: "flex", flexWrap: "wrap", gap: "6px 16px" }}>
            <span>Filings overlay: <span className="mono" style={{ color: K.text }}>{ov.catalyst != null ? `${ov.catalyst >= 0 ? "+" : ""}${ov.catalyst.toFixed(2)}` : "0.00"}</span></span>
            <span>Fundamentals: <span className="mono" style={{ color: K.text }}>{ov.fundamentals != null ? `${ov.fundamentals >= 0 ? "+" : ""}${ov.fundamentals.toFixed(2)}` : "0.00"}</span></span>
            <span>News: <span className="mono" style={{ color: K.text }}>{ov.news != null ? `${ov.news >= 0 ? "+" : ""}${ov.news.toFixed(2)}` : "0.00"}</span></span>
            {ov.qualityMult != null && ov.qualityMult !== 1 && (
              <span>Quality mult: <span className="mono" style={{ color: K.text }}>×{ov.qualityMult.toFixed(2)}</span></span>
            )}
          </div>
        </div>

        <div>
          <SL>Sizing, risk &amp; fundamentals</SL>
          <div style={ROW}><span className="secondary">Live weight (after market gate)</span><span className="mono">{(sizing.liveWeight * 100).toFixed(1)}%</span></div>
          <div style={ROW}><span className="secondary">Full-bull ERC weight</span><span className="mono">{(sizing.fullBullWeight * 100).toFixed(1)}%</span></div>
          <div style={ROW}><span className="secondary">Portfolio risk share (ERC)</span><span className="mono">{sizing.riskSharePct != null ? `${sizing.riskSharePct.toFixed(1)}%` : "—"}</span></div>
          <div style={ROW}><span className="secondary">60d volatility / NEPSE beta</span><span className="mono">{sizing.volAnnPct != null ? `${sizing.volAnnPct.toFixed(1)}%` : "—"} · {sizing.beta != null ? sizing.beta.toFixed(2) : "—"}</span></div>
          <div style={ROW}><span className="secondary">Liquidity percentile</span><span className="mono">{sizing.liquidityPct != null ? `${Math.round(sizing.liquidityPct)}th` : "—"}</span></div>
          <div style={ROW}>
            <span className="secondary">P/E · P/B · ROE · EPS</span>
            <span className="mono">
              {fund.pe != null ? fund.pe.toFixed(1) : "—"} · {fund.pb != null ? fund.pb.toFixed(1) : "—"} · {fund.roe != null ? `${fund.roe.toFixed(1)}%` : "—"} · {fund.eps != null ? fund.eps.toFixed(1) : "—"}
            </span>
          </div>
        </div>
      </div>

      <hr className="divider" />
      <div className="grid-responsive" style={{ display: "grid", gridTemplateColumns: "1.2fr 1fr", gap: SP.huge }}>
        <div>
          <SL right={`${data.filings?.length || 0} extracted`}>Corporate filings</SL>
          {data.filings?.length > 0 ? (
            <div>
              {data.filings.map((f, idx) => {
                const badge = CATALYST_LABELS[f.catalystType] || CATALYST_LABELS.other;
                const url = safeUrl(f.sourceUrl);
                return (
                  <div key={f.id || idx} style={{ ...ROW, alignItems: "flex-start", gap: 10 }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 3, flexWrap: "wrap" }}>
                        <span style={{ fontSize: 12, fontFamily: K.fontMono, color: badge.tone, border: `1px solid ${badge.tone}`, borderRadius: 4, padding: "1px 5px" }}>
                          {badge.text}
                        </span>
                        {f.date && <span className="mono muted" style={{ fontSize: 12 }}>{shortDate(f.date, true)}</span>}
                        <span className="mono" style={{ fontSize: 12, color: f.score >= 0 ? K.positive : K.negative }}>
                          {f.score >= 0 ? "+" : ""}{f.score.toFixed(2)}
                        </span>
                      </div>
                      <div style={{ fontSize: 13, color: K.textSecondary, lineHeight: 1.5 }}>
                        {url ? (
                          <a href={url} target="_blank" rel="noopener noreferrer" className="link" style={{ color: K.textSecondary }}>
                            {f.summary || f.title}
                          </a>
                        ) : (f.summary || f.title)}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="note" style={{ marginTop: 0 }}>No corporate filings tagged for {data.ticker} yet.</p>
          )}
        </div>

        <div>
          <SL right="Last 14 days">Recent news</SL>
          {data.recentNews?.length > 0 ? (
            <div>
              {data.recentNews.map((n, idx) => {
                const url = safeUrl(n.url);
                const tone = n.sentiment === "positive" ? K.positive : n.sentiment === "negative" ? K.negative : K.textMuted;
                return (
                  <div key={idx} style={{ ...ROW, alignItems: "flex-start", gap: 10 }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: 13, color: K.text, lineHeight: 1.45 }}>
                        {url ? (
                          <a href={url} target="_blank" rel="noopener noreferrer" className="link" style={{ color: K.text }}>
                            {n.title}
                          </a>
                        ) : n.title}
                      </div>
                      <div style={{ fontSize: 12, color: K.textMuted, marginTop: 2 }}>
                        {n.source}{n.date ? ` · ${shortDate(n.date)}` : ""} · <span style={{ color: tone }}>{n.sentiment}</span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="note" style={{ marginTop: 0 }}>No ticker-specific headlines in the last 14 days.</p>
          )}
        </div>
      </div>
    </div>
  );
}

export { StockTearsheet };
