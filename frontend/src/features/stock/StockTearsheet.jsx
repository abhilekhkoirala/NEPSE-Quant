import { useEffect, useState } from "react";
import { K, SP, ROW } from "../../components/common/theme.js";
import { PageHeader } from "../../components/layout/PageHeader.jsx";
import { SL } from "../../components/layout/Panel.jsx";
import { MetricRow } from "../../components/common/MetricCard.jsx";
import { StockChart } from "../../components/charts/StockChart.jsx";
import { More } from "../../components/common/More.jsx";
import { shortDate, safeUrl } from "../../lib/format.js";
import signalsApi from "../../lib/api/signals.js";

const FACTORS = [
  ["near52w", "Near 52-week high"],
  ["lowVol", "Low volatility"],
  ["sectorMom", "Sector momentum"],
  ["topo", "Network"],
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
const fmtScore = v => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(2)}` : "—");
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
      .catch(err => { if (!cancelled) { setError(err.message || "Could not load stock tearsheet."); setLoading(false); } });
    return () => { cancelled = true; };
  }, [ticker]);

  if (loading) {
    return (
      <div>
        <button type="button" className="link" onClick={onBack} style={{ marginBottom: SP.lg, fontSize: 14 }}>
          Back
        </button>
        <p className="note">Loading {ticker} tearsheet…</p>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div>
        <button type="button" className="link" onClick={onBack} style={{ marginBottom: SP.lg, fontSize: 14 }}>
          Back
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
  const peers = data.competitors || [];
  const tickerLink = (t, note) => (
    <span><button type="button" className="ticker-btn" onClick={() => onSelectTicker?.(t)}>{t}</button> <span className="secondary">{note}</span></span>
  );

  return (
    <div>
      <button type="button" className="link" onClick={onBack} style={{ minHeight: 44 }}>Back</button>

      <PageHeader
        title={data.ticker}
        subtitle={`Ranked ${data.rank} of ${data.totalRanked}. ${data.sector}.`}
        right={<div className="stock-price">
          <div style={{ fontSize: 44, fontWeight: 200, lineHeight: 1.1 }}>{fmtPrice(data.price)}</div>
          <span className="secondary">{fmtPct(perf.own20d)} over 20 days{data.asOfDate ? `, to ${shortDate(data.asOfDate)}` : ""}</span>
        </div>}
      />

      <StockChart ticker={data.ticker} history={data.priceHistory} peers={peers} />

      <hr className="divider" />
      <div className="columns" style={{ fontSize: 17 }}>
        <section><SL>Why it stands out</SL><p style={{ margin: 0 }}>{data.why}</p></section>
        <section><SL>What to watch</SL><p style={{ margin: 0 }}>{data.risk}</p></section>
      </div>

      <hr className="divider" />
      <div className="columns" style={{ "--cols": 3, columnGap: 48 }}>
        <section>
          <SL>What drives its rank</SL>
          {FACTORS.map(([k, label]) => (
            <div key={k} className="row"><span>{label}</span><span className="mono">{fmtScore(factors[k])}</span></div>
          ))}
          <p className="note" style={{ fontSize: 13 }}>Above zero pulls the rank up, below zero pulls it down.</p>
        </section>
        <section>
          <SL right="20 days">Moves with it</SL>
          {peers.length > 0 ? peers.map(p => (
            <div key={p.ticker} className="row">
              {tickerLink(p.ticker, p.rank != null ? `ranked ${p.rank}` : "")}
              <span className="mono" style={{ color: p.ret20d >= 0 ? K.positive : K.negative }}>{fmtPct(p.ret20d)}</span>
            </div>
          )) : <p className="note" style={{ marginTop: 0 }}>No other {data.sector.toLowerCase()} stock moves closely with it.</p>}
        </section>
        <section>
          <SL right="Good for balance">Moves differently</SL>
          {data.diversifiers?.length > 0 ? data.diversifiers.map(d => (
            <div key={d.ticker} className="row">{tickerLink(d.ticker, d.sector)}{d.rank != null && <span className="secondary">ranked {d.rank}</span>}</div>
          )) : <p className="note" style={{ marginTop: 0 }}>No pairs available.</p>}
        </section>
      </div>

      <hr className="divider" />
      <MetricRow columns={4} items={[
        { label: "Model weight now", value: `${(sizing.liveWeight * 100).toFixed(1)}%` },
        { label: "Weight when fully invested", value: `${(sizing.fullBullWeight * 100).toFixed(1)}%` },
        { label: "Price to earnings", value: fund.pe != null ? fund.pe.toFixed(1) : "—" },
        { label: "Return on equity", value: fund.roe != null ? `${fund.roe.toFixed(1)}%` : "—" },
      ]} />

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

      <More title="Risk and scoring detail">
        <div style={ROW}><span className="secondary">Portfolio risk share (ERC)</span><span className="mono">{sizing.riskSharePct != null ? `${sizing.riskSharePct.toFixed(1)}%` : "—"}</span></div>
        <div style={ROW}><span className="secondary">60d volatility / NEPSE beta</span><span className="mono">{sizing.volAnnPct != null ? `${sizing.volAnnPct.toFixed(1)}%` : "—"} · {sizing.beta != null ? sizing.beta.toFixed(2) : "—"}</span></div>
        <div style={ROW}><span className="secondary">Liquidity percentile</span><span className="mono">{sizing.liquidityPct != null ? `${Math.round(sizing.liquidityPct)}th` : "—"}</span></div>
        <div style={ROW}>
          <span className="secondary">P/E · P/B · ROE · EPS</span>
          <span className="mono">
            {fund.pe != null ? fund.pe.toFixed(1) : "—"} · {fund.pb != null ? fund.pb.toFixed(1) : "—"} · {fund.roe != null ? `${fund.roe.toFixed(1)}%` : "—"} · {fund.eps != null ? fund.eps.toFixed(1) : "—"}
          </span>
        </div>
        <div style={{ marginTop: SP.md, fontSize: 13, color: K.textSecondary, display: "flex", flexWrap: "wrap", gap: "6px 16px" }}>
          <span>Filings overlay: <span className="mono" style={{ color: K.text }}>{ov.catalyst != null ? `${ov.catalyst >= 0 ? "+" : ""}${ov.catalyst.toFixed(2)}` : "0.00"}</span></span>
          <span>Fundamentals: <span className="mono" style={{ color: K.text }}>{ov.fundamentals != null ? `${ov.fundamentals >= 0 ? "+" : ""}${ov.fundamentals.toFixed(2)}` : "0.00"}</span></span>
          <span>News: <span className="mono" style={{ color: K.text }}>{ov.news != null ? `${ov.news >= 0 ? "+" : ""}${ov.news.toFixed(2)}` : "0.00"}</span></span>
          {ov.qualityMult != null && ov.qualityMult !== 1 && (
            <span>Quality mult: <span className="mono" style={{ color: K.text }}>×{ov.qualityMult.toFixed(2)}</span></span>
          )}
        </div>
      </More>
    </div>
  );
}

export { StockTearsheet };
