import { useState, useMemo, Fragment } from "react";
import { BarChart, Bar, Cell, XAxis, YAxis, Tooltip, ResponsiveContainer } from "recharts";
import { K, SP, TTP } from "../../components/common/theme.js";
import { SL } from "../../components/layout/Panel.jsx";
import { FundamentalsPanel } from "./FundamentalsPanel.jsx";
import { FlashCell } from "../../components/common/FlashCell.jsx";
import { Sparkline } from "../../components/charts/Sparkline.jsx";
import { rankStocks, moveText } from "../../lib/ranking.js";

const COLUMNS = [
  { key: "rank", label: "Rank", num: true, sortable: true },
  { key: "ticker", label: "Ticker" },
  { key: "sector", label: "Sector" },
  { key: "price", label: "Price", num: true, sortable: true },
  { key: "chg", label: "60 days", num: true, sortable: true },
  { key: "trend", label: "Trend" },
  { key: "signal", label: "Signal", num: true, sortable: true, title: "Model score, adjusted for news and filings" },
  { key: "weight", label: "Weight", num: true, sortable: true, title: "Share of the portfolio the model would hold" },
  { key: "news", label: "News", title: "Headlines from the last 7 days" },
  { key: "delta", label: "Change", num: true, sortable: true, title: "Signal change since the last run" },
];

const FACTORS = [["near52w", "Near 52-week high"], ["lowVol", "Low volatility"], ["sectorMom", "Sector momentum"], ["topo", "Topology"]];

function FactorBars({ factors }) {
  if (!factors) return null;
  const max = Math.max(...FACTORS.map(([k]) => Math.abs(factors[k] ?? 0)), 1e-6);
  return (
    <div className="factor-bars">
      <div style={{ color: K.text, fontWeight: 600, marginBottom: SP.sm }}>What drives the score</div>
      {FACTORS.map(([k, label]) => {
        const v = factors[k] ?? 0;
        const w = (Math.abs(v) / max) * 50;
        return (
          <div key={k} className="factor-row">
            <span>{label}</span>
            <span className="factor-track"><span style={{ left: v >= 0 ? "50%" : `${50 - w}%`, width: `${w}%`, background: v >= 0 ? K.accent : K.textMuted }} /></span>
            <span className="mono right">{v >= 0 ? "+" : ""}{v.toFixed(2)}</span>
          </div>
        );
      })}
    </div>
  );
}

// Reads only from the composed result/newsData props, no calculation of
// its own beyond trivial client-side scans (news-sentiment tally,
// signal-delta) that were already here before the redesign.
function Signals({ result, newsData = [], onSelectTicker }) {
  const [search, setSearch] = useState("");
  const [sector, setSector] = useState("all");
  const [selectedTicker, setSelectedTicker] = useState(null);
  const [sort, setSort] = useState({ key: "rank", dir: 1 });
  const topN = result.params?.topN ?? 18;

  // signalData arrives pre-sorted by signal desc (backend/src/services/
  // pipelineService.js) — rank is just that order's index, not a
  // separately computed ranking.
  const ranked = useMemo(() => rankStocks(result).map(d => {
    const path = d.sparkline60 || [];
    const prev = result.prevSignals?.[d.ticker];
    return {
      ...d, path,
      chg: path.length > 1 ? path[path.length - 1] / path[0] - 1 : null,
      price: result.lastPriceByTicker?.[d.ticker] ?? null,
      delta: prev != null ? d.signal - prev : null,
    };
  }), [result]);
  const sectors = useMemo(() => Array.from(new Set(result.signalData.map(d => d.sector))).sort(), [result.signalData]);

  const filtered = ranked.filter(d =>
    (sector === "all" || d.sector === sector) &&
    (d.ticker.toLowerCase().includes(search.toLowerCase()) || d.sector.toLowerCase().includes(search.toLowerCase()))
  ).sort((a, b) => ((a[sort.key] ?? -Infinity) - (b[sort.key] ?? -Infinity) || a.rank - b.rank) * sort.dir);
  const toggleSort = key => setSort(s => s.key === key ? { key, dir: -s.dir } : { key, dir: key === "rank" ? 1 : -1 });

  const chartData = [...result.signalData].sort((a, b) => Math.abs(b.signal) - Math.abs(a.signal)).slice(0, 50);
  const chartHeight = Math.max(420, chartData.length * 17);

  const tickerSentiment = {};
  const cutoff = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  for (const item of newsData) {
    if (!item.tickers_mentioned?.length) continue;
    if (item.date && item.date < cutoff) continue;
    for (const t of item.tickers_mentioned) {
      if (!tickerSentiment[t]) tickerSentiment[t] = { pos: 0, neg: 0 };
      if (item.sentiment_hint === "positive") tickerSentiment[t].pos++;
      if (item.sentiment_hint === "negative") tickerSentiment[t].neg++;
    }
  }

  return (<div>
    <div className="filter-bar">
      <div className="filter-bar-group">
        <input className="input" value={search} onChange={e => setSearch(e.target.value)} placeholder="Search ticker or sector" aria-label="Search ticker or sector" style={{ width: 220 }} />
        <select className="input" aria-label="Sector" value={sector} onChange={e => setSector(e.target.value)} style={{ width: 160 }}>
          <option value="all">All sectors</option>
          {sectors.map(s => <option key={s} value={s}>{s}</option>)}
        </select>
      </div>
      <span style={{ fontSize: 13, color: K.textMuted }}>{filtered.length === ranked.length ? `${ranked.length} stocks` : `${filtered.length} of ${ranked.length} stocks`}</span>
    </div>

    <div className="data-table-scroll">
      <table className="data-table">
        <thead>
          <tr>
            {COLUMNS.map(c => (
              <th key={c.key} className={c.num ? "num" : undefined} data-align={c.num ? "right" : undefined} title={c.title}
                aria-sort={sort.key === c.key ? (sort.dir === 1 ? "ascending" : "descending") : undefined}>
                {c.sortable
                  ? <button className={`th-sort${sort.key === c.key ? " sort-active" : ""}`} onClick={() => toggleSort(c.key)}>{c.label}{sort.key === c.key ? (sort.dir === 1 ? " ↑" : " ↓") : ""}</button>
                  : c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {filtered.map(d => {
            const ns = tickerSentiment[d.ticker];
            const sentBadge = ns
              ? ns.neg > ns.pos
                ? <span title={`${ns.neg} negative, ${ns.pos} positive headlines`} style={{ color: K.negative }}>▼</span>
                : ns.pos > ns.neg
                  ? <span title={`${ns.pos} positive, ${ns.neg} negative headlines`} style={{ color: K.positive }}>▲</span>
                  : <span title="Mixed news" style={{ color: K.textMuted }}>●</span>
              : <span style={{ color: K.textMuted }}>—</span>;
            const delta = d.delta;
            const deltaEl = delta == null
              ? <span style={{ color: K.textMuted }}>—</span>
              : Math.abs(delta) < 0.005
                ? <span style={{ color: K.textMuted }}>≈0</span>
                : <span title={`Was ${(d.signal - delta).toFixed(2)}`} style={{ color: delta > 0 ? K.positive : K.negative }}>{delta > 0 ? "+" : ""}{delta.toFixed(2)}</span>;
            const lastPrice = d.price;
            const isSelected = selectedTicker === d.ticker;
            return (
              <Fragment key={d.ticker}>
                <tr className={`clickable${isSelected ? " selected" : ""}`} onClick={() => setSelectedTicker(isSelected ? null : d.ticker)}>
                  <td className="num" data-align="right" style={{ color: K.textMuted }}>{d.rank}</td>
                  <td style={{ fontFamily: K.fontMono, color: K.text, fontWeight: 600, whiteSpace: "nowrap" }}>{d.ticker} <span className="secondary" style={{ fontFamily: K.fontUI, fontWeight: 400, fontSize: 13 }}>{moveText(d, topN)}</span></td>
                  <td style={{ color: K.textMuted, fontSize: 13 }}>{d.sector}</td>
                  <td className="num" data-align="right" style={{ color: K.text }}><FlashCell value={lastPrice} format={v => v ? v.toFixed(2) : "—"} /></td>
                  <td className="num" data-align="right" style={{ color: d.chg == null ? K.textMuted : d.chg >= 0 ? K.positive : K.negative }}>{d.chg == null ? "—" : `${d.chg >= 0 ? "+" : ""}${(d.chg * 100).toFixed(1)}%`}</td>
                  <td><Sparkline data={d.path} color={K.textSecondary} /></td>
                  <td className="num" data-align="right" style={{ color: K.text }}>{d.signal.toFixed(2)}</td>
                  <td className="num" data-align="right" style={{ color: K.text }}>{(d.weight * 100).toFixed(1)}%</td>
                  <td>{sentBadge}</td>
                  <td className="num" data-align="right">{deltaEl}</td>
                </tr>
                {isSelected && (
                  <tr>
                    <td colSpan={COLUMNS.length} style={{ padding: 0, borderBottom: `1px solid ${K.border}` }}>
                      <div className="signal-detail">
                        <div>
                          <FactorBars factors={d.factors} />
                          {onSelectTicker && (
                            <button type="button" className="link" style={{ marginTop: SP.md, fontSize: 13 }} onClick={() => onSelectTicker(d.ticker)}>
                              Open full tearsheet →
                            </button>
                          )}
                        </div>
                        <FundamentalsPanel ticker={d.ticker} price={lastPrice} />
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
    {newsData.length === 0 && (
      <div style={{ marginTop: SP.sm, fontSize: 13, color: K.textMuted, fontStyle: "italic" }}>
        Run scrape_news.py to enable per-ticker sentiment badges
      </div>
    )}

    <hr className="divider" />
    <SL right="The 50 strongest, up or down">Signal strength</SL>
    <ResponsiveContainer width="100%" height={chartHeight}>
      <BarChart data={chartData} layout="vertical" margin={{ top: 0, right: 14, bottom: 0, left: 48 }}>
        <XAxis type="number" stroke={K.border} tick={{ fontSize: 13, fill: K.textMuted, fontFamily: K.fontUI }} />
        <YAxis type="category" dataKey="ticker" interval={0} stroke={K.border} tick={{ fontSize: 13, fill: K.text, fontFamily: K.fontMono }} width={48} />
        <Tooltip {...TTP} formatter={v => [v.toFixed(2), "Signal"]} />
        <Bar dataKey="signal" radius={[0, 2, 2, 0]}>
          {chartData.map(e => <Cell key={e.ticker} fill={e.signal > 0 ? K.accent : K.textMuted} />)}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  </div>);
}

export { Signals };
