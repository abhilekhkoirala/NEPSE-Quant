import { K, SP } from "./theme.js";

const TONE_COLOR = { positive: K.positive, negative: K.negative, warning: K.warning, accent: K.text, neutral: K.text, muted: K.textMuted };

// One labelled figure. Unboxed: a hairline and spacing do the grouping.
function MetricCard({ label, value, tone = "neutral", hint = null, color = null }) {
  return (
    <div style={{ padding: `${SP.md + 2}px 0 0`, borderTop: `1px solid ${K.border}`, minWidth: 0 }}>
      <div style={{ fontSize: 14, color: K.textSecondary, marginBottom: SP.xs }}>{label}</div>
      <div style={{ fontSize: 28, fontWeight: 300, letterSpacing: "-0.02em", color: color || TONE_COLOR[tone] || K.text }}>{value}</div>
      {hint && <div style={{ fontSize: 13, color: K.textMuted, marginTop: SP.xs }}>{hint}</div>}
    </div>
  );
}

function MetricRow({ items, columns = 4 }) {
  return (
    <div className="metric-row" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
      {items.map((it, i) => <MetricCard key={it.label ?? i} {...it} />)}
    </div>
  );
}

export { MetricCard, MetricRow };
