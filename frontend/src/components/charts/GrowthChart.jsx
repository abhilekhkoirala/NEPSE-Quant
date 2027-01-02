import { useMemo } from "react";
import { monthYear, shortDate } from "../../lib/format.js";
import { useScrub } from "../../lib/useScrub.js";
import { linePath } from "../../lib/ridges.js";
import { ScrubTip } from "./ScrubTip.jsx";

const W = 1000, H = 380, POINTS = 260, BETWEEN = 9;

// What Rs. 100 became in the strategy and in the index. The faint lines fill
// the space between the two, so the gap is easy to see. Rows that carry `tbill`
// also get a dashed line for T-bills.
function GrowthChart({ curve, benchmarkLabel, name = "strategy", height = H }) {
  const view = useMemo(() => {
    if (!curve || curve.length < 2) return null;
    const stride = Math.max(1, Math.floor(curve.length / POINTS));
    const rows = curve.filter((_, i) => i % stride === 0 || i === curve.length - 1);
    const a = rows.map(r => r.equity * 100), b = rows.map(r => r.benchmark * 100);
    const c = Number.isFinite(rows[0].tbill) ? rows.map(r => r.tbill * 100) : null;
    const all = [...a, ...b, ...(c || [])], lo = Math.min(...all), hi = Math.max(...all);
    const dates = [0, 1, 2, 3, 4, 5, 6].map(k => rows[Math.round((k / 6) * (rows.length - 1))].date);
    const short = Date.parse(rows.at(-1).date) - Date.parse(rows[0].date) < 200 * 86400000;
    const y = v => H - 14 - ((v - lo) / (hi - lo || 1)) * (H - 34);
    return {
      rows, a, b, c, y, tbill: c && linePath(c, W, y),
      strategy: linePath(a, W, y), index: linePath(b, W, y),
      between: Array.from({ length: BETWEEN }, (_, k) => linePath(a.map((v, i) => b[i] + (v - b[i]) * ((k + 1) / (BETWEEN + 1))), W, y)),
      ticks: [...new Set(dates)].map(d => (short ? shortDate(d) : monthYear(d))),
    };
  }, [curve]);
  const { index, left, handlers } = useScrub(view?.rows.length || 0);
  if (!view) return <p className="note">This run has no equity curve.</p>;

  const { rows, a, b, c, y } = view;
  const rs = v => `Rs. ${v.toFixed(1)}`;
  const last = rows.length - 1;
  return (
    <figure className="index-chart bleed">
      <div className="index-chart-plot" style={{ height }} role="img" {...handlers}
        aria-label={`Rs. 100 became ${rs(a[last])} in the ${name}${c ? "," : " and"} ${rs(b[last])} in the ${benchmarkLabel}${c ? ` and ${rs(c[last])} in T-bills` : ""}`}>
        <svg aria-hidden="true" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
          {view.between.map((d, k) => <path key={k} d={d} fill="none" stroke="var(--text)" strokeOpacity={0.08 + 0.02 * k} vectorEffect="non-scaling-stroke" />)}
          <path d={view.index} fill="none" stroke="var(--text-secondary)" strokeWidth="1.6" vectorEffect="non-scaling-stroke" />
          {view.tbill && <path d={view.tbill} fill="none" stroke="var(--text-secondary)" strokeWidth="1.6" strokeDasharray="5 5" vectorEffect="non-scaling-stroke" />}
          <path d={view.strategy} fill="none" stroke="var(--text)" strokeWidth="2.2" vectorEffect="non-scaling-stroke" />
        </svg>
        {index != null && (
          <ScrubTip left={left} top={(y(a[index]) / H) * 100}>
            <strong>{rs(a[index])}</strong>
            <span>{benchmarkLabel} {rs(b[index])}</span>
            {c && <span>T-bills {rs(c[index])}</span>}
            <span>{shortDate(rows[index].date, true)}</span>
          </ScrubTip>
        )}
      </div>
      <div className="axis"><div className="bleed-pad">
        <div className="index-axis">{view.ticks.map((d, i) => <span key={i}>{d}</span>)}</div>
        <figcaption>The bright line is the {name}{c ? "," : " and"} the grey line is the {benchmarkLabel}{c ? " and the dashed line is T-bills" : ""}. {c ? "Each started with Rs. 100." : "The space between them is the gap."}</figcaption>
      </div></div>
    </figure>
  );
}

export { GrowthChart };
