import { useEffect, useState } from "react";
import { LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, ReferenceLine } from "recharts";
import { K, SP } from "../../components/common/theme.js";
import { SL } from "../../components/layout/Panel.jsx";
import { MetricRow } from "../../components/common/MetricCard.jsx";
import { RangeTooltip } from "../../components/charts/RangeTooltip.jsx";
import { shortDate } from "../../lib/format.js";
import paperLedgerApi from "../../lib/api/paperLedger.js";

const IC_LABELS = [
  ["near52w", "Near 52-week high"],
  ["lowVol", "Low volatility"],
  ["peerLead20", "Peer lead (20d)"],
  ["peerCatchUp", "Peer catch-up"],
  ["topo", "Topology"],
  ["catalysts", "Corporate filings"],
];

const fmtPct = v => (Number.isFinite(v) ? `${v >= 0 ? "+" : ""}${v.toFixed(2)}%` : "—");

// Live zero-lookahead out-of-sample paper-trading track record.
// Grades daily picks after market close with NEPSE 0.45% fees, CGT, and
// lower-circuit exit locks — never backfills fabricated history.
function PaperTrackRecord() {
  const [ledger, setLedger] = useState(null);

  useEffect(() => {
    let cancelled = false;
    paperLedgerApi.getLedger()
      .then(res => { if (!cancelled) setLedger(res); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  if (!ledger || !ledger.loaded) {
    return (
      <div>
        <hr className="divider" />
        <SL>Live paper track record</SL>
        <p className="note" style={{ marginTop: 0 }}>
          The daily out-of-sample paper ledger initializes on the next market-close run and grades every pick transparently against real NEPSE closes.
        </p>
      </div>
    );
  }

  const s = ledger.summary || {};
  const entries = ledger.entries || [];
  const chartRows = entries.map(e => ({
    date: e.date,
    topLeaders: e.equities?.topLeaders ?? 1,
    peerCatchUp: e.equities?.peerCatchUp ?? 1,
    balanced: e.equities?.balanced ?? 1,
    benchmark: e.equities?.benchmark ?? 1,
  }));

  const items = [
    { label: "Top Leaders (live)", value: fmtPct(s.topLeaders?.retPct), tone: (s.topLeaders?.retPct ?? 0) > 0 ? "positive" : (s.topLeaders?.retPct ?? 0) < 0 ? "negative" : "neutral" },
    { label: "Peer Catch-Up (live)", value: fmtPct(s.peerCatchUp?.retPct), tone: (s.peerCatchUp?.retPct ?? 0) > 0 ? "positive" : (s.peerCatchUp?.retPct ?? 0) < 0 ? "negative" : "neutral" },
    { label: "Balanced + Gate (live)", value: fmtPct(s.balanced?.retPct), tone: (s.balanced?.retPct ?? 0) > 0 ? "positive" : (s.balanced?.retPct ?? 0) < 0 ? "negative" : "neutral" },
    { label: "NEPSE Index", value: fmtPct(s.benchmark?.retPct), tone: (s.benchmark?.retPct ?? 0) > 0 ? "positive" : (s.benchmark?.retPct ?? 0) < 0 ? "negative" : "neutral" },
  ];

  const ic = ledger.rollingFactorIC || {};
  const hasIc = IC_LABELS.some(([k]) => (ic[k]?.samples ?? 0) > 0);

  return (
    <div>
      <hr className="divider" />
      <SL right={ledger.inceptionDate ? `Since ${shortDate(ledger.inceptionDate, true)} · ${ledger.sessions} session${ledger.sessions === 1 ? "" : "s"}` : undefined}>
        Live paper track record (out-of-sample)
      </SL>

      <MetricRow columns={4} items={items} />

      <p className="note" style={{ marginTop: SP.sm }}>
        {ledger.sessions === 0
          ? `Day 0 locked on ${shortDate(ledger.inceptionDate, true)} (${s.topLeaders?.holdingsCount || 0} Top Leaders, ${s.peerCatchUp?.holdingsCount || 0} Peer Catch-Up). First graded session records after the next NEPSE close with 0.45% brokerage, CGT, and lower-circuit locks.`
          : `Graded daily at NEPSE close with 0.45%/side fees, dated CGT, and lower-circuit exit locks. Top Leaders max DD ${(s.topLeaders?.maxDD ?? 0).toFixed(1)}% · Peer Catch-Up max DD ${(s.peerCatchUp?.maxDD ?? 0).toFixed(1)}%.`}
      </p>

      {chartRows.length >= 2 && (
        <div style={{ marginTop: SP.lg }}>
          <ResponsiveContainer width="100%" height={220}>
            <LineChart data={chartRows} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
              <XAxis
                dataKey="date"
                tickFormatter={v => shortDate(v)}
                minTickGap={36}
                stroke={K.border}
                tick={{ fontSize: 13, fill: K.textMuted, fontFamily: K.fontUI }}
              />
              <YAxis
                stroke={K.border}
                tick={{ fontSize: 13, fill: K.textMuted, fontFamily: K.fontUI }}
                domain={["auto", "auto"]}
                width={48}
              />
              <Tooltip
                content={
                  <RangeTooltip
                    format={v => v.toFixed(3)}
                    series={[
                      { key: "topLeaders", label: "Top Leaders" },
                      { key: "peerCatchUp", label: "Peer Catch-Up" },
                      { key: "balanced", label: "Balanced + Gate" },
                      { key: "benchmark", label: "NEPSE Index" },
                    ]}
                  />
                }
              />
              <ReferenceLine y={1} stroke={K.border} strokeDasharray="4 4" />
              <Line type="monotone" dataKey="topLeaders" stroke={K.text} strokeWidth={2} dot={false} />
              <Line type="monotone" dataKey="peerCatchUp" stroke={K.accent} strokeWidth={1.8} dot={false} />
              <Line type="monotone" dataKey="balanced" stroke={K.textSecondary} strokeWidth={1.5} dot={false} />
              <Line type="monotone" dataKey="benchmark" stroke={K.textMuted} strokeDasharray="3 3" strokeWidth={1.3} dot={false} />
            </LineChart>
          </ResponsiveContainer>
          <div style={{ display: "flex", gap: SP.md, marginTop: SP.xs, fontSize: 13, color: K.textMuted, flexWrap: "wrap" }}>
            <span style={{ color: K.text }}>— Top Leaders</span>
            <span style={{ color: K.accent }}>— Peer Catch-Up</span>
            <span style={{ color: K.textSecondary }}>— Balanced + Gate</span>
            <span>- - NEPSE Index</span>
          </div>
        </div>
      )}

      {hasIc && (
        <div style={{ marginTop: SP.xl }}>
          <SL right="Rolling 20-session realized Spearman Rank IC">Signal health</SL>
          <div className="data-table-scroll">
            <table className="data-table" style={{ minWidth: 420 }}>
              <thead>
                <tr>
                  <th>Signal</th>
                  <th className="num" data-align="right">Mean IC</th>
                  <th className="num" data-align="right">Hit rate</th>
                  <th className="num" data-align="right">Sessions</th>
                </tr>
              </thead>
              <tbody>
                {IC_LABELS.map(([key, label]) => {
                  const r = ic[key] || {};
                  const v = r.meanIC;
                  return (
                    <tr key={key}>
                      <td>{label}</td>
                      <td className="num" data-align="right" style={{ color: v == null ? K.textMuted : v > 0 ? K.positive : v < 0 ? K.negative : K.text }}>
                        {v != null ? `${v >= 0 ? "+" : ""}${v.toFixed(3)}` : "—"}
                      </td>
                      <td className="num" data-align="right" style={{ color: K.textSecondary }}>
                        {r.hitRate != null ? `${r.hitRate.toFixed(0)}%` : "—"}
                      </td>
                      <td className="num" data-align="right" style={{ color: K.textMuted }}>
                        {r.samples ?? 0}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

export { PaperTrackRecord };
