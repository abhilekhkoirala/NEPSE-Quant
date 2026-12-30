import { useState, useMemo } from "react";
import { K } from "../../components/common/theme.js";
import { Line, ShowMore } from "../../components/common/Lines.jsx";
import { PageHeader } from "../../components/layout/PageHeader.jsx";
import { SL } from "../../components/layout/Panel.jsx";
import { rankStocks, moveText } from "../../lib/ranking.js";
import { unit, smooth, linePath, closed } from "../../lib/ridges.js";

const FACTORS = [["near52w", "Near 52-week high"], ["lowVol", "Low volatility"], ["sectorMom", "Sector momentum"], ["topo", "Similar stocks"]];
const RIDGES = 16, ROW_H = 43, TOP = 84, W = 560;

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

// The strongest stocks as ridges, then every other stock on one line each.
function Signals({ result, onSelectTicker }) {
  const [search, setSearch] = useState("");
  const [sector, setSector] = useState("all");
  const [selectedTicker, setSelectedTicker] = useState(null);
  const topN = result.params?.topN ?? 18;

  const ranked = useMemo(() => rankStocks(result).map(d => {
    const path = d.sparkline60 || [];
    return {
      ...d, path,
      chg: path.length > 1 ? path[path.length - 1] / path[0] - 1 : null,
      price: result.lastPriceByTicker?.[d.ticker] ?? null,
    };
  }), [result]);
  const sectors = useMemo(() => Array.from(new Set(result.signalData.map(d => d.sector))).sort(), [result.signalData]);

  const matches = useMemo(() => {
    const q = search.trim().toLowerCase();
    return ranked.filter(d => (sector === "all" || d.sector === sector) && (d.ticker.toLowerCase().includes(q) || d.sector.toLowerCase().includes(q)));
  }, [ranked, sector, search]);
  const ridges = useMemo(() => matches.slice(0, RIDGES), [matches]);
  const rest = matches.slice(RIDGES);

  const sel = ridges.find(d => d.ticker === selectedTicker) || ridges[0];
  // The side panel is hidden on narrow screens, so a tap opens the stock instead.
  const pick = t => (window.matchMedia("(max-width: 1100px)").matches ? onSelectTicker?.(t) : setSelectedTicker(t));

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
          <button type="button" className="link" style={{ minHeight: 44, marginTop: 8 }} onClick={() => onSelectTicker?.(sel.ticker)}>Open its page</button>
        </aside>
      </div>
    )}

    {rest.length > 0 && (
      <section className="calm-section">
        <h2 className="calm-title" style={{ marginBottom: 4 }}>{matches.length === ranked.length ? `All ${ranked.length} stocks` : `${matches.length} stocks match`}</h2>
        <p className="calm-about" style={{ marginTop: 0 }}>The next ones after the {RIDGES} above.</p>
        <ShowMore key={`${sector}|${search}`} items={rest} first={10} step={25} render={d => (
          <Line key={d.ticker} name={<><span className="calm-rank">{d.rank}</span>{d.ticker}</>} text={d.short} end={fmtPrice(d.price)} onClick={() => onSelectTicker?.(d.ticker)} />
        )} />
      </section>
    )}
  </div>);
}

export { Signals };
