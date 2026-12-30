import { useMemo, useState } from "react";
import { REGIME_LABELS } from "../common/theme.js";
import { shortDate, monthYear } from "../../lib/format.js";

const W = 1000, H = 290;

// Benchmark index line with stress and crisis periods shaded in grey.
// `market` comes ready-made from GET /api/regime/history.
function IndexChart({ market }) {
  const [hover, setHover] = useState(null);
  const pts = market?.points;

  const { path, bands, ticks, y } = useMemo(() => {
    if (!pts || pts.length < 2) return { path: "", bands: [], ticks: [], y: () => 0 };
    const levels = pts.map(p => p.level);
    const lo = Math.min(...levels) * 0.98, hi = Math.max(...levels) * 1.02;
    const yOf = v => H - ((v - lo) / (hi - lo)) * H;
    const n = pts.length;
    const out = [];
    let i = 0;
    while (i < n) {
      let j = i;
      while (j < n && pts[j].regime === pts[i].regime) j++;
      if (pts[i].regime === "stress" || pts[i].regime === "crisis") {
        out.push({ regime: pts[i].regime, left: (i / (n - 1)) * 100, width: ((Math.min(j, n - 1) - i) / (n - 1)) * 100 });
      }
      i = j;
    }
    return {
      path: pts.map((p, k) => `${k ? "L" : "M"}${((k / (n - 1)) * W).toFixed(1)} ${yOf(p.level).toFixed(1)}`).join(""),
      bands: out,
      ticks: [0, 1, 2, 3, 4, 5, 6].map(k => pts[Math.round((k / 6) * (n - 1))].date),
      y: yOf,
    };
  }, [pts]);

  if (!pts || pts.length < 2) return <p className="note">No index history is available for this run.</p>;

  const last = pts[pts.length - 1];
  const onMove = e => {
    const box = e.currentTarget.getBoundingClientRect();
    const k = Math.round(((e.clientX - box.left) / box.width) * (pts.length - 1));
    setHover(Math.max(0, Math.min(pts.length - 1, k)));
  };
  const h = hover == null ? null : pts[hover];
  const hx = hover == null ? 0 : (hover / (pts.length - 1)) * 100;
  const fmt = v => v.toLocaleString("en-US", { maximumFractionDigits: 0 });

  return (
    <figure className="index-chart">
      <div
        className="index-chart-plot" role="img"
        aria-label={`${market.label} from ${shortDate(pts[0].date, true)} to ${shortDate(last.date, true)}, last at ${fmt(last.level)}, with stress and crisis periods shaded`}
        onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={() => setHover(null)}
      >
        {bands.map((b, i) => (
          <div key={i} className={`index-band ${b.regime}`} style={{ left: `${b.left}%`, width: `${b.width}%` }}>
            {b.width > 7 && <span>{REGIME_LABELS[b.regime]}</span>}
          </div>
        ))}
        <svg aria-hidden="true" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
          <path d={path} fill="none" stroke="var(--text)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
        </svg>
        {h && (<>
          <div className="index-cross" style={{ left: `${hx}%` }} />
          <div className="index-dot" style={{ left: `${hx}%`, top: `${(y(h.level) / H) * 100}%` }} />
          <div className="index-tip" style={hx > 70 ? { right: `calc(${100 - hx}% + 10px)` } : { left: `calc(${hx}% + 10px)` }}>
            <strong>{fmt(h.level)}</strong>
            <span>{shortDate(h.date, true)}{h.regime ? `, ${REGIME_LABELS[h.regime]?.toLowerCase()}` : ""}</span>
          </div>
        </>)}
      </div>
      <div className="index-axis">{ticks.map((d, i) => <span key={i}>{monthYear(d)}</span>)}</div>
      <figcaption>
        {market.label}{market.rebased ? ", starting at 100" : ""}, {fmt(last.level)} on {shortDate(last.date)}.{" "}
        {bands.length > 0 ? bands.some(b => b.regime === "crisis") ? "Shaded periods are stress, and the brighter shade is crisis." : "Shaded periods are when the market was in stress." : "No stress or crisis periods in this window."}
      </figcaption>
    </figure>
  );
}

export { IndexChart };
