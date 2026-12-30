import { useId, useMemo } from "react";
import { REGIME_LABELS } from "../common/theme.js";
import { shortDate, monthYear } from "../../lib/format.js";
import { useScrub } from "../../lib/useScrub.js";
import { ScrubTip } from "./ScrubTip.jsx";
import { unit, smooth, linePath, closed } from "../../lib/ridges.js";

const W = 1000, H = 430, FOOT = 26, RISE = 0.5;

// Benchmark index line in front, its sectors as faint ridges behind it, and
// stress and crisis periods shaded under the line. `market` comes ready-made
// from GET /api/regime/history.
function IndexChart({ market }) {
  const clip = useId();
  const pts = market?.points;
  const { index: hover, left: hx, handlers } = useScrub(pts?.length || 0);
  const sectors = market?.sectors;

  const view = useMemo(() => {
    if (!pts || pts.length < 2) return null;
    const n = pts.length;
    const level = unit(pts.map(p => p.level));
    const y = v => H - FOOT - v * H * RISE;
    const bands = [];
    let i = 0;
    while (i < n) {
      let j = i;
      while (j < n && pts[j].regime === pts[i].regime) j++;
      if (pts[i].regime === "stress" || pts[i].regime === "crisis") {
        bands.push({ regime: pts[i].regime, x: (i / (n - 1)) * W, w: ((Math.min(j, n - 1) - i) / (n - 1)) * W });
      }
      i = j;
    }
    const behind = (sectors || []).slice(0, 12);
    const step = behind.length > 1 ? (H * 0.36) / (behind.length - 1) : 0;
    return {
      n, level, y, bands,
      line: linePath(level, W, y),
      ridges: behind.map((s, k) => linePath(smooth(unit(s.path), 3), W, v => H * 0.32 + k * step - v * H * 0.24)),
      ticks: [0, 1, 2, 3, 4, 5, 6].map(k => pts[Math.round((k / 6) * (n - 1))].date),
    };
  }, [pts, sectors]);

  if (!view) return <p className="note">No index history is available for this run.</p>;

  const { n, level, y, bands, line, ridges, ticks } = view;
  const last = pts[n - 1];
  const h = hover == null ? null : pts[hover];
  const fmt = v => v.toLocaleString("en-US", { maximumFractionDigits: 0 });
  const area = closed(line, W, H);

  return (
    <figure className="index-chart bleed">
      <div
        className="index-chart-plot" role="img"
        aria-label={`${market.label} from ${shortDate(pts[0].date, true)} to ${shortDate(last.date, true)}, last at ${fmt(last.level)}, with stress and crisis periods shaded`}
        {...handlers}
      >
        <svg aria-hidden="true" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
          {ridges.map((d, k) => (
            <g key={k}>
              <path d={closed(d, W, H)} fill="var(--bg)" />
              <path d={d} fill="none" stroke="var(--text)" strokeOpacity={0.13 + 0.03 * k} vectorEffect="non-scaling-stroke" />
            </g>
          ))}
          <path d={area} fill="var(--bg)" />
          {bands.map((b, i) => (
            <g key={i}>
              <clipPath id={`${clip}${i}`}><rect x={b.x} y="0" width={b.w} height={H} /></clipPath>
              <path d={area} fill={b.regime === "crisis" ? "#2B313A" : "#171B21"} clipPath={`url(#${clip}${i})`} />
            </g>
          ))}
          <path d={line} fill="none" stroke="var(--text)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
        </svg>
        <div className="art-dot" style={{ left: "calc(100% - 6px)", top: `${(y(level[n - 1]) / H) * 100}%` }} />
        {h && (
          <ScrubTip left={hx} top={(y(level[hover]) / H) * 100}>
            <strong>{fmt(h.level)}</strong>
            <span>{shortDate(h.date, true)}{h.regime ? `, ${REGIME_LABELS[h.regime]?.toLowerCase()}` : ""}</span>
          </ScrubTip>
        )}
      </div>
      <div className="axis"><div className="bleed-pad">
        <div className="index-axis">{ticks.map((d, i) => <span key={i}>{monthYear(d)}</span>)}</div>
        <figcaption>
          The bright line is the {market.label}{market.rebased ? ", starting at 100" : ""}, {fmt(last.level)} on {shortDate(last.date)}.{" "}
          {ridges.length > 0 && "The faint ridges are its sectors, each drawn to its own scale. "}
          {bands.length > 0 ? bands.some(b => b.regime === "crisis") ? "Shaded periods are stress, and the brighter shade is crisis." : "Shaded periods are when the market was in stress." : ""}
        </figcaption>
      </div></div>
    </figure>
  );
}

export { IndexChart };
