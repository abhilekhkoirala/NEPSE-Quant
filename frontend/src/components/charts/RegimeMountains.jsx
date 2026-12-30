import { useMemo } from "react";

const W = 1000, H = 330, ROWS = 30, COLS = 160, PEAK = 84, SPREAD = 0.052;

// The map of stocks (result.terrain.points, close together when they move
// alike) drawn as ridges, back to front. Height is how many stocks sit nearby.
function ridges(points) {
  const height = (u, v) => points.reduce((sum, p) => {
    const dx = (p.x - u) / SPREAD, dy = (p.y - v) / (SPREAD * 1.2);
    return sum + Math.exp(-0.5 * (dx * dx + dy * dy));
  }, 0);
  const grid = Array.from({ length: ROWS }, (_, j) => Array.from({ length: COLS }, (_, i) => (
    height(-0.12 + 1.24 * i / (COLS - 1), -0.08 + 1.16 * j / (ROWS - 1))
  )));
  const max = Math.max(...grid.flat(), 1e-6);
  // Fit the ridges to the frame, whether the tall ones fall at the back or not.
  const lift = grid.map(row => Math.max(...row) / max * PEAK);
  const top = Math.max(...lift.map((l, j) => (l - (H - 10) * j / (ROWS - 1)) / (1 - j / ROWS))) + 4;
  const step = (H - top - 6) / (ROWS - 1);
  return grid.map((row, j) => row.map((z, i) => (
    `${i ? "L" : "M"}${(i / (COLS - 1) * W).toFixed(1)} ${(top + j * step - z / max * PEAK).toFixed(1)}`
  )).join(""));
}

function RegimeMountains({ points }) {
  const lines = useMemo(() => points?.length > 1 ? ridges(points) : null, [points]);
  if (!lines) return <p className="note">Not enough stocks to draw this for the current run.</p>;
  return (
    <svg className="mountains" role="img" aria-label="Ridges that rise where many stocks move alike" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
      {lines.map((d, j) => (
        <g key={j}>
          <path d={`${d}L${W} ${H}L0 ${H}Z`} fill="var(--bg)" />
          <path d={d} fill="none" stroke="var(--text)" strokeOpacity={0.35 + 0.6 * j / (ROWS - 1)} strokeWidth="1.4" vectorEffect="non-scaling-stroke" />
        </g>
      ))}
    </svg>
  );
}

export { RegimeMountains };
