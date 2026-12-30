import { useMemo } from "react";
import { monthYear, shortDate } from "../../lib/format.js";
import { useScrub } from "../../lib/useScrub.js";
import { linePath } from "../../lib/ridges.js";
import { ScrubTip } from "./ScrubTip.jsx";

const W = 1000, H = 380, POINTS = 260, BETWEEN = 9;

// What Rs. 100 became in the strategy and in the index. The faint lines fill
// the space between the two, so the gap is easy to see.
function GrowthChart({ curve, benchmarkLabel }) {
  const view = useMemo(() => {
    if (!curve || curve.length < 2) return null;
    const stride = Math.max(1, Math.floor(curve.length / POINTS));
    const rows = curve.filter((_, i) => i % stride === 0 || i === curve.length - 1);
    const a = rows.map(r => r.equity * 100), b = rows.map(r => r.benchmark * 100);
    const lo = Math.min(...a, ...b), hi = Math.max(...a, ...b);
    const y = v => H - 14 - ((v - lo) / (hi - lo || 1)) * (H - 34);
    return {
      rows, a, b, y,
      strategy: linePath(a, W, y), index: linePath(b, W, y),
      between: Array.from({ length: BETWEEN }, (_, k) => linePath(a.map((v, i) => b[i] + (v - b[i]) * ((k + 1) / (BETWEEN + 1))), W, y)),
      ticks: [0, 1, 2, 3, 4, 5, 6].map(k => rows[Math.round((k / 6) * (rows.length - 1))].date),
    };
  }, [curve]);
  const { index, left, handlers } = useScrub(view?.rows.length || 0);
  if (!view) return <p className="note">This run has no equity curve.</p>;

  const { rows, a, b, y } = view;
  const rs = v => `Rs. ${v.toFixed(1)}`;
  const last = rows.length - 1;
  return (
    <figure className="index-chart bleed">
      <div className="index-chart-plot" style={{ height: H }} role="img" {...handlers}
        aria-label={`Rs. 100 became ${rs(a[last])} in the strategy and ${rs(b[last])} in the ${benchmarkLabel}`}>
        <svg aria-hidden="true" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
          {view.between.map((d, k) => <path key={k} d={d} fill="none" stroke="var(--text)" strokeOpacity={0.08 + 0.02 * k} vectorEffect="non-scaling-stroke" />)}
          <path d={view.index} fill="none" stroke="var(--text-secondary)" strokeWidth="1.6" vectorEffect="non-scaling-stroke" />
          <path d={view.strategy} fill="none" stroke="var(--text)" strokeWidth="2.2" vectorEffect="non-scaling-stroke" />
        </svg>
        {index != null && (
          <ScrubTip left={left} top={(y(a[index]) / H) * 100}>
            <strong>{rs(a[index])}</strong>
            <span>{benchmarkLabel} {rs(b[index])}</span>
            <span>{shortDate(rows[index].date, true)}</span>
          </ScrubTip>
        )}
      </div>
      <div className="axis"><div className="bleed-pad">
        <div className="index-axis">{view.ticks.map((d, i) => <span key={i}>{monthYear(d)}</span>)}</div>
        <figcaption>The bright line is the strategy and the grey line is the {benchmarkLabel}. The space between them is the gap.</figcaption>
      </div></div>
    </figure>
  );
}

export { GrowthChart };
