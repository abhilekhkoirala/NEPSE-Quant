import { useState, useEffect, useMemo } from "react";
import { AreaChart, Area, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, ReferenceLine } from "recharts";
import { K, SP } from "../../components/common/theme.js";
import { SL } from "../../components/layout/Panel.jsx";
import { RangeTooltip } from "../../components/charts/RangeTooltip.jsx";
import { MetricRow } from "../../components/common/MetricCard.jsx";
import { monthYear } from "../../lib/format.js";
import backtestsApi from "../../lib/api/backtests.js";
import { PaperTrackRecord } from "./PaperTrackRecord.jsx";

// The bootstrap risk band (resampled percentile band around the realized
// curve) is computed server-side (backend/src/quant/backtest.js, exposed
// at GET /api/backtests/current/risk-band) and merged with the curve here
// for the chart — no modeling happens in this component.
function BacktestResults({ result }) {
  const m = result.m;
  const weights = result.signalData.map(d => d.weight).filter(w => w > 0);
  const hhi = +(weights.reduce((a, w) => a + w * w, 0) * 10000).toFixed(0);
  const effN = hhi > 0 ? +(10000 / hhi).toFixed(1) : weights.length;

  const [band, setBand] = useState([]);
  useEffect(() => {
    let cancelled = false;
    backtestsApi.getRiskBand().then(r => { if (!cancelled) setBand(r.band); }).catch(() => {});
    return () => { cancelled = true; };
  }, [result.id]);

  const dayIndex = useMemo(() => { const map = new Map(); result.curve.forEach(c => map.set(c.day, c)); return map; }, [result.curve]);
  const chartData = useMemo(() => {
    if (band && band.length > 0) {
      return band.map(b => {
        const c = dayIndex.get(b.day);
        if (!c) return null;
        return { day: b.day, date: c.date, p10: b.p10, p25: b.p25, p50: b.p50, p75: b.p75, p90: b.p90, equity: c.equity, benchmark: c.benchmark };
      }).filter(Boolean);
    }
    const curve = result.curve || [];
    if (curve.length === 0) return [];
    const stride = Math.max(1, Math.floor(curve.length / 130));
    return curve.filter((_, idx) => idx % stride === 0 || idx === curve.length - 1)
      .map(c => ({ day: c.day, date: c.date, equity: c.equity, benchmark: c.benchmark }));
  }, [band, dayIndex, result.curve]);

  const benLabel = result.benchmarkLabel || "Benchmark";
  const tg = result.trendGateState;
  const fw = result.factorWeights;
  const yearly = result.yearlyBreakdown || [];
  const halves = result.splitHalfMetrics || [];

  const headline = [
    { label: "Annual return", value: `${m.annRet}%`, tone: m.annRet > 0 ? "positive" : "negative" },
    { label: "Sharpe", value: m.sharpe, tone: "neutral" },
    { label: "Max drawdown", value: `${m.maxDD}%`, tone: m.maxDD <= -15 ? "negative" : "neutral" },
    { label: "Volatility", value: `${m.annVol}%`, tone: "neutral" },
  ];

  const riskMetrics = [
    { label: "Max drawdown", value: `${m.maxDD}%`, warn: m.maxDD <= -15 },
    { label: "Sharpe ratio", value: m.sharpe },
    { label: "Volatility a year", value: `${m.annVol}%` },
    { label: "CVaR 5%", value: `${m.cvar5}%`, warn: m.cvar5 <= -3 },
    { label: "Calmar", value: m.calmar },
    { label: "Hit rate", value: `${m.hitRate}%` },
    { label: "Trading cost drag", value: m.txDrag != null ? `${m.txDrag}%` : "—", warn: (m.txDrag ?? 0) > 10 },
    { label: "Effective holdings", value: effN },
  ];

  const fmtPct = (v) => `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;

  return (
    <div>
      <MetricRow columns={4} items={headline} />
      <div style={{ fontSize: 13, color: K.textMuted, marginTop: SP.sm, display: "flex", flexWrap: "wrap", gap: "4px 10px", alignItems: "center" }}>
        <span>
          Total return <span style={{ color: m.totRet >= 0 ? K.positive : K.negative, fontFamily: K.fontMono }}>{fmtPct(m.totRet)}</span>
        </span>
        <span>·</span>
        <span>
          {benLabel} <span style={{ color: K.textSecondary, fontFamily: K.fontMono }}>{fmtPct(m.benRet)}</span>
        </span>
        <span>·</span>
        <span>
          Excess <span style={{ color: (m.totRet - m.benRet) >= 0 ? K.positive : K.negative, fontFamily: K.fontMono }}>{fmtPct(m.totRet - m.benRet)}</span>
        </span>
        {tg && tg.maLen > 0 && (
          <>
            <span>·</span>
            <span>
              Trend Gate (SMA{tg.maLen}):{" "}
              <span style={{ color: tg.currentState === "bull" ? K.positive : tg.currentState === "caution" ? (K.warning || "#f59e0b") : K.negative, fontFamily: K.fontMono, fontWeight: 600 }}>
                {tg.currentState.toUpperCase()} ({tg.pctVsMA >= 0 ? "+" : ""}{tg.pctVsMA}%)
              </span>
            </span>
          </>
        )}
      </div>

      <div className="grid-responsive" style={{ display: "grid", gridTemplateColumns: "1fr", gap: SP.xl, marginTop: SP.xl }}>
        <div style={{ minWidth: 0 }}>
          <SL right="The grey band shows the range from resampled daily returns">Strategy against the index</SL>
          <ResponsiveContainer width="100%" height={320}>
            <AreaChart data={chartData} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
              <defs>
                <linearGradient id="bqband90" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={K.textMuted} stopOpacity={0.14} /><stop offset="100%" stopColor={K.textMuted} stopOpacity={0} /></linearGradient>
                <linearGradient id="bqband75" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={K.textMuted} stopOpacity={0.22} /><stop offset="100%" stopColor={K.textMuted} stopOpacity={0} /></linearGradient>
              </defs>
              <XAxis dataKey={chartData[0]?.date ? "date" : "day"} tickFormatter={v => typeof v === "string" ? monthYear(v) : v} minTickGap={48} stroke={K.border} tick={{ fontSize: 13, fill: K.textMuted, fontFamily: K.fontUI }} />
              <YAxis stroke={K.border} tick={{ fontSize: 13, fill: K.textMuted, fontFamily: K.fontUI }} domain={["auto", "auto"]} />
              <Tooltip content={<RangeTooltip format={v => v.toFixed(2)} series={[{ key: "equity", label: "Strategy" }, { key: "benchmark", label: benLabel }]} />} />
              <ReferenceLine y={1} stroke={K.border} strokeDasharray="4 4" />
              <Area type="monotone" dataKey="p90" stroke="none" fill="url(#bqband90)" dot={false} activeDot={false} name="90th pct" />
              <Area type="monotone" dataKey="p75" stroke="none" fill="url(#bqband75)" dot={false} activeDot={false} name="75th pct" />
              <Area type="monotone" dataKey="p25" stroke="none" fill="url(#bqband90)" dot={false} activeDot={false} fillOpacity={0} name="25th pct" />
              <Line type="monotone" dataKey="p90" stroke={K.textMuted} strokeDasharray="3 2" strokeWidth={1} dot={false} activeDot={false} name="90th" />
              <Line type="monotone" dataKey="p10" stroke={K.textMuted} strokeDasharray="3 2" strokeWidth={1} dot={false} activeDot={false} name="10th" />
              <Line type="monotone" dataKey="p50" stroke={K.textMuted} strokeWidth={1} dot={false} activeDot={false} name="Bootstrap median" />
              <Line type="monotone" dataKey="benchmark" stroke={K.accent} strokeDasharray="2 2" strokeWidth={1.3} dot={false} name={benLabel} />
              <Line type="monotone" dataKey="equity" stroke={K.text} strokeWidth={2.2} dot={false} name="Strategy" />
            </AreaChart>
          </ResponsiveContainer>
          <div style={{ display: "flex", gap: SP.md, marginTop: SP.xs, fontSize: 13, color: K.textMuted, flexWrap: "wrap" }}>
            <span style={{ color: K.text }}>— Strategy</span>
            <span style={{ color: K.accent }}>- - {benLabel}</span>
            <span style={{ opacity: 0.8 }}>— Middle of the range</span>
            <span style={{ opacity: 0.6 }}>Typical range, 10th to 90th percentile</span>
          </div>
        </div>
      </div>

      <hr className="divider" />
      <SL>Risk</SL>
      <div className="metric-row" style={{ gridTemplateColumns: "repeat(4, 1fr)", columnGap: SP.lg, rowGap: SP.sm }}>
        {riskMetrics.map(r => (
          <div key={r.label} style={{ padding: "8px 0", borderBottom: `1px solid ${K.border}` }}>
            <div style={{ fontSize: 13, color: K.textSecondary, marginBottom: 3 }}>{r.label}</div>
            <div style={{ fontSize: 16, fontFamily: K.fontMono, color: r.warn ? K.negative : r.good ? K.positive : K.text }}>{r.value}</div>
          </div>
        ))}
      </div>

      {fw && fw.lowVol != null && (
        <div style={{ marginTop: SP.md, fontSize: 13, color: K.textMuted, display: "flex", flexWrap: "wrap", gap: "6px 14px" }}>
          <span style={{ color: K.textSecondary, fontWeight: 500 }}>Factor weights:</span>
          <span style={{ fontFamily: K.fontMono }}>Low-Vol {(fw.lowVol * 100).toFixed(0)}%</span>
          <span style={{ fontFamily: K.fontMono }}>Near-52w-High {((fw.near52w ?? 0) * 100).toFixed(0)}%</span>
          <span style={{ fontFamily: K.fontMono }}>Sector Mom {((fw.sectorMom ?? 0) * 100).toFixed(0)}%</span>
          <span style={{ fontFamily: K.fontMono }}>Topology {(fw.topo * 100).toFixed(0)}%</span>
        </div>
      )}

      {(yearly.length > 0 || halves.length > 0) && (
        <>
          <hr className="divider" />
          <div className="grid-responsive" style={{ display: "grid", gridTemplateColumns: halves.length > 0 ? "1.35fr 1fr" : "1fr", gap: SP.xl }}>
            {yearly.length > 0 && (
              <div>
                <SL>Year by year</SL>
                <div style={{ overflowX: "auto" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13, fontFamily: K.fontMono }}>
                    <thead>
                      <tr style={{ borderBottom: `1px solid ${K.border}`, color: K.textMuted, textAlign: "right" }}>
                        <th style={{ textAlign: "left", padding: "6px 8px 6px 0", fontWeight: 500 }}>Year</th>
                        <th style={{ padding: "6px 8px", fontWeight: 500 }}>Strategy</th>
                        <th style={{ padding: "6px 8px", fontWeight: 500 }}>{benLabel}</th>
                        <th style={{ padding: "6px 8px", fontWeight: 500 }}>Alpha</th>
                        <th style={{ padding: "6px 0 6px 8px", fontWeight: 500 }}>Max DD</th>
                      </tr>
                    </thead>
                    <tbody>
                      {yearly.map(y => (
                        <tr key={y.year} style={{ borderBottom: `1px solid ${K.border}` }}>
                          <td style={{ textAlign: "left", padding: "6px 8px 6px 0", color: K.text }}>{y.year}</td>
                          <td style={{ textAlign: "right", padding: "6px 8px", color: y.stratRet >= 0 ? K.positive : K.negative }}>{fmtPct(y.stratRet)}</td>
                          <td style={{ textAlign: "right", padding: "6px 8px", color: K.textSecondary }}>{fmtPct(y.benRet)}</td>
                          <td style={{ textAlign: "right", padding: "6px 8px", color: y.alpha >= 0 ? K.positive : K.negative }}>{fmtPct(y.alpha)}</td>
                          <td style={{ textAlign: "right", padding: "6px 0 6px 8px", color: y.maxDD <= -15 ? K.negative : K.textSecondary }}>{y.maxDD.toFixed(1)}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {halves.length > 0 && (
              <div>
                <SL>First half and second half</SL>
                <div style={{ display: "flex", flexDirection: "column", gap: SP.sm }}>
                  {halves.map(h => (
                    <div key={h.label} style={{ padding: "10px 12px", border: `1px solid ${K.border}`, borderRadius: 6 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, marginBottom: 4 }}>
                        <span style={{ fontWeight: 500, color: K.text }}>{h.label}</span>
                        <span style={{ color: K.textMuted, fontFamily: K.fontMono, fontSize: 13 }}>
                          {h.startDate && h.endDate ? `${h.startDate} → ${h.endDate}` : `${h.days}d`}
                        </span>
                      </div>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: "2px 14px", fontSize: 13, fontFamily: K.fontMono }}>
                        <span style={{ color: h.stratRet >= 0 ? K.positive : K.negative }}>Strat {fmtPct(h.stratRet)}</span>
                        <span style={{ color: K.textSecondary }}>Mkt {fmtPct(h.benRet)}</span>
                        <span style={{ color: h.alpha >= 0 ? K.positive : K.negative }}>α {fmtPct(h.alpha)}</span>
                        <span style={{ color: K.textMuted }}>SR {h.sharpe}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
          <div style={{ marginTop: SP.md, fontSize: 13, color: K.textMuted, lineHeight: 1.55 }}>
            Note (Survivorship &amp; Subperiod Stability): The scraped NEPSE stock list reflects currently listed equities (omitting historical delistings/mergers), and both halves share the same parameters — treat backtest figures as survivorship-biased stability diagnostics rather than pure out-of-sample returns.
          </div>
        </>
      )}

      <PaperTrackRecord />
    </div>
  );
}

export { BacktestResults };
