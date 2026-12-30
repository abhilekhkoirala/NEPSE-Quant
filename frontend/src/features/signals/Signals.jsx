import { useState, useMemo } from "react";
import { K } from "../../components/common/theme.js";
import { PageHeader } from "../../components/layout/PageHeader.jsx";
import { SL } from "../../components/layout/Panel.jsx";
import { Sparkline } from "../../components/charts/Sparkline.jsx";
import { rankStocks, moveText } from "../../lib/ranking.js";
import { unit, smooth, linePath, closed } from "../../lib/ridges.js";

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
const FACTORS = [["near52w", "Near 52-week high"], ["lowVol", "Low volatility"], ["sectorMom", "Sector momentum"], ["topo", "Network"]];
const RIDGES = 16, ROW_H = 43, TOP = 84, W = 560, SHORT = 25;

const fmtPrice = v => (Number.isFinite(v) ? v.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : "—");
const signed = (v, d) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(d)}`;

function FactorBars({ factors }) {
  if (!factors) return null;
  const max = Math.max(...FACTORS.map(([k]) => Math.abs(factors[k] ?? 0)), 1e-6);
  return (<>
    {FACTORS.map(([k, label]) => {
      const v = factors[k] ?? 0;
      const w = (Math.abs(v) / max) * 50;
      return (
        <div key={k} className="factor-row">
          <span>{label}</span>
          <span className="factor-track"><span style={{ left: v >= 0 ? "50%" : `${50 - w}%`, width: `${w}%`, background: v >= 0 ? K.accent : K.textMuted }} /></span>
          <span className="mono right">{signed(v, 2)}</span>
        </div>
      );
    })}
    <p className="note" style={{ fontSize: 13 }}>Right of the line pulls the rank up, left pulls it down.</p>
  </>);
}

// The strongest stocks as stacked price lines, front one last.
function RidgeList({ rows, selected, onPick }) {
  const height = TOP + rows.length * ROW_H + 10;
  const shapes = useMemo(() => rows.map((d, j) => {
    if (d.path.length < 2) return null;
    const y0 = TOP + j * ROW_H;
    const line = linePath(smooth(unit(d.path), 1), W, v => y0 + 4 - v * 68);
    return { line, area: closed(line, W, y0 + 26) };
  }), [rows]);
  return (
    <div className="ridge-list" style={{ height }}>
      <svg aria-hidden="true" viewBox={`0 0 ${W} ${height}`} preserveAspectRatio="none">
        {shapes.map((s, j) => s && (
          <g key={rows[j].ticker}>
            <path d={s.area} fill="var(--bg)" />
            <path d={s.line} fill="none" vectorEffect="non-scaling-stroke"
              stroke={rows[j].ticker === selected ? "var(--accent)" : "var(--text)"}
              strokeWidth={rows[j].ticker === selected ? 2.2 : 1.3}
              strokeOpacity={rows[j].ticker === selected ? 1 : 0.85 - 0.03 * j} />
          </g>
        ))}
      </svg>
      {rows.map((d, j) => (
        <button key={d.ticker} type="button" className="ridge-row" aria-pressed={d.ticker === selected}
          style={{ top: TOP + j * ROW_H - 22, height: ROW_H }} onClick={() => onPick(d.ticker)}>
          <span><span className="mono secondary" style={{ fontSize: 14 }}>{d.rank}</span><strong>{d.ticker}</strong></span>
          <span className="mono" style={{ fontSize: 15 }}>{fmtPrice(d.price)}</span>
        </button>
      ))}
    </div>
  );
}

// Reads only from the composed result/newsData props. The one calculation is a
// tally of recent headlines per stock.
function Signals({ result, newsData = [], onSelectTicker }) {
  const [search, setSearch] = useState("");
  const [sector, setSector] = useState("all");
  const [selectedTicker, setSelectedTicker] = useState(null);
  const [sort, setSort] = useState({ key: "rank", dir: 1 });
  const [all, setAll] = useState(false);
  const topN = result.params?.topN ?? 18;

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

  const matches = useMemo(() => {
    const q = search.trim().toLowerCase();
    return ranked.filter(d => (sector === "all" || d.sector === sector) && (d.ticker.toLowerCase().includes(q) || d.sector.toLowerCase().includes(q)));
  }, [ranked, sector, search]);
  const ridges = useMemo(() => matches.slice(0, RIDGES), [matches]);
  // Stocks without a value stay last in both directions.
  const sorted = [...matches].sort((a, b) => {
    const x = a[sort.key], y = b[sort.key];
    if (x == null || y == null) return (x == null) - (y == null) || a.rank - b.rank;
    return (x - y || a.rank - b.rank) * sort.dir;
  });
  const shown = all ? sorted : sorted.slice(0, SHORT);
  const toggleSort = key => setSort(s => s.key === key ? { key, dir: -s.dir } : { key, dir: key === "rank" ? 1 : -1 });

  const sel = ridges.find(d => d.ticker === selectedTicker) || ridges[0];
  // The side panel is hidden on narrow screens, so a tap opens the stock instead.
  const pick = t => (window.matchMedia("(max-width: 1100px)").matches ? onSelectTicker?.(t) : setSelectedTicker(t));

  const tickerSentiment = useMemo(() => {
    const out = {};
    const cutoff = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
    for (const item of newsData) {
      if (!item.tickers_mentioned?.length || (item.date && item.date < cutoff)) continue;
      for (const t of item.tickers_mentioned) {
        out[t] ||= { pos: 0, neg: 0 };
        if (item.sentiment_hint === "positive") out[t].pos++;
        if (item.sentiment_hint === "negative") out[t].neg++;
      }
    }
    return out;
  }, [newsData]);

  return (<div>
    <PageHeader title={`${ranked.length} stocks, strongest first.`} subtitle="Select a stock to see what drives it."
      right={<div className="filter-bar-group signal-filters">
        <input className="input" value={search} onChange={e => setSearch(e.target.value)} placeholder="Find a stock or sector" aria-label="Find a stock or sector" style={{ width: 210, minHeight: 44, fontSize: 16 }} />
        <select className="input" aria-label="Sector" value={sector} onChange={e => setSector(e.target.value)} style={{ width: 170, minHeight: 44, fontSize: 16 }}>
          <option value="all">All sectors</option>
          {sectors.map(s => <option key={s} value={s}>{s}</option>)}
        </select>
      </div>} />

    {!sel ? <p className="note">No stock matches that. Try a ticker such as {ranked[0]?.ticker}, or a sector.</p> : (
      <div className="ridges">
        <div>
          <RidgeList rows={ridges} selected={sel.ticker} onPick={pick} />
          <p className="note" style={{ fontSize: 13 }}>Each line is a stock's price over the last 60 trading days, drawn to its own scale.</p>
        </div>
        <aside className="ridge-aside" aria-live="polite">
          <div className="ticker-big">{sel.ticker}</div>
          <p className="secondary" style={{ margin: "12px 0 0", fontSize: 17 }}>{sel.sector}{moveText(sel, topN) ? `, ${moveText(sel, topN)}` : ""}</p>
          <div className="columns" style={{ gap: 20, margin: "26px 0 30px" }}>
            {[["Rank", sel.rank], ["Price, Rs.", fmtPrice(sel.price)], ["Model weight", `${(sel.weight * 100).toFixed(1)}%`], ["Over 60 days", sel.chg == null ? "—" : `${signed(sel.chg * 100, 1)}%`],
              ["Price to earnings", sel.fundamentals?.pe?.toFixed(1) ?? "—"], ["Return on equity", sel.fundamentals?.roe != null ? `${sel.fundamentals.roe.toFixed(1)}%` : "—"]].map(([a, b]) => (
              <div key={a}><div className="figure-lg">{b}</div><span className="secondary">{a}</span></div>
            ))}
          </div>
          <SL>What drives it</SL>
          <FactorBars factors={sel.factors} />
          <button type="button" className="link" style={{ minHeight: 44, marginTop: 8 }} onClick={() => onSelectTicker?.(sel.ticker)}>Open tearsheet</button>
        </aside>
      </div>
    )}

    {sel && (<>
      <hr className="divider" />
      <SL right={matches.length === ranked.length ? null : `${matches.length} of ${ranked.length} stocks`}>The full ranking</SL>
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
            {shown.map(d => {
              const ns = tickerSentiment[d.ticker];
              const news = !ns ? ["—", K.textMuted] : ns.neg > ns.pos ? ["Bad", K.negative] : ns.pos > ns.neg ? ["Good", K.positive] : ["Mixed", K.textSecondary];
              return (
                <tr key={d.ticker} className="clickable" onClick={() => onSelectTicker?.(d.ticker)}>
                  <td className="num" data-align="right" style={{ color: K.textMuted }}>{d.rank}</td>
                  <td style={{ whiteSpace: "nowrap" }}><button type="button" className="ticker-btn" onClick={e => { e.stopPropagation(); onSelectTicker?.(d.ticker); }}>{d.ticker}</button> <span className="secondary" style={{ fontSize: 13 }}>{moveText(d, topN)}</span></td>
                  <td className="secondary">{d.sector}</td>
                  <td className="num" data-align="right">{fmtPrice(d.price)}</td>
                  <td className="num" data-align="right" style={{ color: d.chg == null ? K.textMuted : d.chg >= 0 ? K.positive : K.negative }}>{d.chg == null ? "—" : `${signed(d.chg * 100, 1)}%`}</td>
                  <td><Sparkline data={d.path} color={K.textSecondary} /></td>
                  <td className="num" data-align="right">{d.signal.toFixed(2)}</td>
                  <td className="num" data-align="right">{(d.weight * 100).toFixed(1)}%</td>
                  <td style={{ color: news[1] }}>{news[0]}</td>
                  <td className="num" data-align="right" style={{ color: d.delta == null || Math.abs(d.delta) < 0.005 ? K.textMuted : d.delta > 0 ? K.positive : K.negative }}>{d.delta == null || Math.abs(d.delta) < 0.005 ? "—" : signed(d.delta, 2)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {sorted.length > SHORT && <button type="button" className="btn btn-lg" style={{ marginTop: 20 }} onClick={() => setAll(a => !a)}>{all ? `Show the first ${SHORT}` : `Show all ${sorted.length}`}</button>}
    </>)}
  </div>);
}

export { Signals };
