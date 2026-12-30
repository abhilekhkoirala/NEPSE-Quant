// Shared maths for the line drawings. Shapes only: no figure is computed here.

// Values scaled to 0..1 by their own lowest and highest point.
function unit(values) {
  const ok = values.filter(Number.isFinite);
  const lo = Math.min(...ok), span = Math.max(...ok) - lo || 1;
  return values.map(v => (Number.isFinite(v) ? (v - lo) / span : 0));
}

function smooth(values, k) {
  return values.map((_, i) => {
    let sum = 0, n = 0;
    for (let j = Math.max(0, i - k); j <= Math.min(values.length - 1, i + k); j++) { sum += values[j]; n++; }
    return sum / n;
  });
}

// SVG path through `values`, spread over `width`, with y(value) for the height.
function linePath(values, width, y) {
  const n = values.length - 1 || 1;
  return values.map((v, i) => `${i ? "L" : "M"}${((i / n) * width).toFixed(1)} ${y(v, i).toFixed(1)}`).join("");
}

const closed = (d, width, bottom) => `${d}L${width} ${bottom}L0 ${bottom}Z`;

export { unit, smooth, linePath, closed };
