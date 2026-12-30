const W = 1000, DAY = 86400000, ROW = 58, TOP = 96;

// Days each issue is open, as ridges that stand taller for a higher score.
// issues: [{ key, label, open: Date, close: Date, score }]
function IssueTimeline({ issues, today }) {
  const from = Math.min(today - 4 * DAY, ...issues.map(i => i.open - DAY));
  const to = Math.max(today + 24 * DAY, ...issues.map(i => +i.close + 3 * DAY));
  const x = t => (t - from) / (to - from);
  const h = TOP + issues.length * ROW + 24;
  const weeks = [7, 14, 21].map(d => today + d * DAY).filter(t => t < to);

  return (
    <figure className="bleed" style={{ marginBottom: 0, marginTop: 0 }}>
      <div className="art" style={{ height: h }} role="img" aria-label="When each issue opens and closes. The table below lists the dates.">
        <svg aria-hidden="true" viewBox={`0 0 ${W} ${h}`} preserveAspectRatio="none">
          {issues.map((it, k) => {
            const y0 = TOP + k * ROW + 30, a = x(+it.open), b = x(+it.close + DAY);
            const mid = (a + b) / 2, half = Math.max((b - a) / 2, 0.012);
            const d = Array.from({ length: 241 }, (_, i) => (
              `${i ? "L" : "M"}${((i / 240) * W).toFixed(1)} ${(y0 - Math.exp(-(((i / 240 - mid) / half) ** 14)) * it.score * 0.6).toFixed(1)}`
            )).join("");
            const live = +it.open <= today && today < +it.close + DAY;
            return (
              <g key={it.key}>
                <path d={`${d}L${W} ${y0 + 40}L0 ${y0 + 40}Z`} fill="var(--bg)" />
                <path d={d} fill="none" stroke="var(--text)" strokeOpacity={live ? 1 : 0.55} strokeWidth={live ? 2 : 1.4} vectorEffect="non-scaling-stroke" />
              </g>
            );
          })}
          <path d={`M${x(today) * W} 20V${h}`} stroke="var(--accent)" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
        </svg>
        <span style={{ position: "absolute", left: `calc(${x(today) * 100}% + 8px)`, top: 14, fontSize: 14, color: "var(--accent)" }}>Today</span>
        {issues.map((it, k) => (
          <span key={it.key} className="art-label" style={{ left: `${Math.min(88, Math.max(12, ((x(+it.open) + x(+it.close + DAY)) / 2) * 100))}%`, top: TOP + k * ROW + 6 }}>{it.label}</span>
        ))}
      </div>
      <div className="axis" style={{ position: "relative", height: 30 }}>
        {weeks.map((t, i) => <span key={t} className="muted" style={{ position: "absolute", top: 8, left: `${x(t) * 100}%`, transform: "translateX(-50%)", fontSize: 13, whiteSpace: "nowrap" }}>In {i + 1} week{i ? "s" : ""}</span>)}
      </div>
      <figcaption className="bleed-pad"><p className="art-caption">Each ridge spans the days an issue is open. The taller it is, the higher its score.</p></figcaption>
    </figure>
  );
}

export { IssueTimeline };
