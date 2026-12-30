const W = 1000, H = 250, LINES = 14, POINTS = 230;

// Decoration for the Analyst page. It carries no data, so it has no label.
const PATHS = Array.from({ length: LINES }, (_, k) => {
  const y0 = 60 + k * 13;
  return Array.from({ length: POINTS }, (_, i) => {
    const x = i / (POINTS - 1);
    const v = Math.exp(-(((x - 0.5) / 0.2) ** 2)) * (Math.sin(x * 70 + k * 0.8) + Math.sin(x * 31 - k * 0.5) + 0.35 * Math.sin(x * 190 + k * 2.3)) * 0.5;
    return `${i ? "L" : "M"}${(x * W).toFixed(1)} ${(y0 - Math.abs(v) * 36).toFixed(1)}`;
  }).join("");
});

function Waves() {
  return (
    <div className="art bleed" style={{ height: H }} aria-hidden="true">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
        {PATHS.map((d, k) => (
          <g key={k}>
            <path d={`${d}L${W} ${H}L0 ${H}Z`} fill="var(--bg)" />
            <path d={d} fill="none" stroke="var(--text)" strokeOpacity={0.12 + 0.06 * k} strokeWidth="1.1" vectorEffect="non-scaling-stroke" />
          </g>
        ))}
      </svg>
    </div>
  );
}

export { Waves };
