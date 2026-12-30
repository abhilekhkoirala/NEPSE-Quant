import { useMemo } from "react";

const W = 1000, REACH = 100, PAD = 44, STEPS = 220, CONTOURS = 9, EDGE = 0.07;

// One line that rises where you hold more than the model and dips where you
// hold less. rows: [{ ticker, gap }] with the gap in percentage points.
function GapChart({ rows }) {
  const view = useMemo(() => {
    const x = i => (rows.length < 2 ? 0.5 : EDGE + (i / (rows.length - 1)) * (1 - 2 * EDGE));
    const spread = Math.min(0.022, 0.3 / rows.length);
    const max = Math.max(...rows.map(r => Math.abs(r.gap)), 1);
    // Leave room only on the side that is used: often every gap is on one side.
    const up = rows.some(r => r.gap > 0), down = rows.some(r => r.gap < 0);
    const mid = up ? REACH + PAD : PAD;
    const height = mid + (down ? REACH + PAD : 16);
    const line = Array.from({ length: STEPS + 1 }, (_, k) => (
      rows.reduce((sum, r, i) => sum + (r.gap / max) * Math.exp(-0.5 * (((k / STEPS) - x(i)) / spread) ** 2), 0)
    ));
    const path = scale => line.map((v, k) => `${k ? "L" : "M"}${((k / STEPS) * W).toFixed(1)} ${(mid - v * scale * REACH).toFixed(1)}`).join("");
    // Name the biggest gaps first, and skip a name that would touch another.
    // Phones have room for fewer names.
    const named = room => {
      const at = [];
      rows.map((r, i) => ({ i, size: Math.abs(r.gap) })).filter(r => r.size >= 0.5).sort((a, b) => b.size - a.size)
        .forEach(({ i }) => { if (at.every(j => Math.abs(x(i) - x(j)) >= room)) at.push(i); });
      return new Set(at);
    };
    const wide = named(0.07), phone = named(0.2);
    return {
      height,
      paths: Array.from({ length: CONTOURS }, (_, k) => path((k + 1) / CONTOURS)),
      labels: rows.map((r, i) => ({ ...r, left: x(i) * 100, top: mid - (r.gap / max) * REACH, big: phone.has(i), named: wide.has(i) || phone.has(i) })).filter(r => r.named),
    };
  }, [rows]);

  return (
    <figure className="bleed" style={{ marginBottom: 0, marginTop: 0 }}>
      <div className="art" style={{ height: view.height }} role="img"
        aria-label={`Distance from the model: ${rows.map(r => `${r.ticker} ${r.gap >= 0 ? "over" : "under"} by ${Math.abs(r.gap).toFixed(1)} points`).join(", ")}`}>
        <svg aria-hidden="true" viewBox={`0 0 ${W} ${view.height}`} preserveAspectRatio="none">
          {view.paths.map((d, k) => (
            <path key={k} d={d} fill="none" stroke="var(--text)" strokeWidth={k === CONTOURS - 1 ? 2 : 1} vectorEffect="non-scaling-stroke"
              strokeOpacity={k === CONTOURS - 1 ? 1 : 0.06 + 0.035 * k} />
          ))}
        </svg>
        {view.labels.map(l => (
          <span key={l.ticker} className={`art-label${l.big ? "" : " wide-only"}`} style={{ left: `${l.left}%`, top: l.gap > 0 ? l.top - 28 : l.top + 6 }}>{l.ticker}</span>
        ))}
      </div>
      <figcaption className="bleed-pad"><p className="art-caption">The line rises where you hold more than the model, and dips where you hold less.</p></figcaption>
    </figure>
  );
}

export { GapChart };
