import { K, SP } from "../common/theme.js";

// Section heading — a real title (title case, as authored), not an
// uppercase/letter-spaced eyebrow label. `right` renders small
// secondary metadata aligned to the far edge.
function SL({ children, right = null, style = {} }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", flexWrap: "wrap", marginBottom: SP.md, gap: `2px ${SP.lg}px`, ...style }}>
      <h2 style={{ fontSize: 24, fontWeight: 300, letterSpacing: "-0.01em", color: K.text }}>{children}</h2>
      {right && <div style={{ fontSize: 14, color: K.textMuted }}>{right}</div>}
    </div>
  );
}

export { SL };
