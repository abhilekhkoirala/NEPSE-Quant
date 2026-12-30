import { useEffect, useRef } from "react";
import { K } from "../common/theme.js";

function Heatmap({ corr, n }) {
  // corr is a flat array (row-major n×n), as returned by GET /api/regime.
  // Rendered to <canvas> rather than n×n SVG <rect> elements so a 300-stock
  // universe creates 1 DOM node instead of 90,000.
  const canvasRef = useRef(null);
  const sz = 270;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !corr || !n || n <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = sz * dpr;
    canvas.height = sz * dpr;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, sz, sz);

    const cell = sz / n;
    const drawSize = cell > 2 ? cell - 0.5 : Math.ceil(cell);
    for (let i = 0; i < n; i++) {
      const rowOff = i * n;
      const y = i * cell;
      for (let j = 0; j < n; j++) {
        if (i === j) {
          ctx.fillStyle = K.border;
        } else {
          const v = corr[rowOff + j] || 0;
          const a = Math.min(0.85, Math.abs(v) * 0.85).toFixed(2);
          ctx.fillStyle = v > 0 ? `rgba(110,155,242,${a})` : `rgba(240,104,108,${a})`;
        }
        ctx.fillRect(j * cell, y, drawSize, drawSize);
      }
    }
  }, [corr, n]);

  return (
    <canvas
      ref={canvasRef}
      width={sz}
      height={sz}
      style={{ width: sz, height: sz, display: "block", borderRadius: 2 }}
      aria-label={`Correlation heatmap for ${n} stocks`}
    />
  );
}

export { Heatmap };
