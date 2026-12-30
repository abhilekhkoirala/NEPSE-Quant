// ============================================================
// Design tokens — quantitative research workstation theme.
//
// Personality: restrained / analytical / information-dense. One accent
// color (blue) carries all interactive/selection meaning; green/red/amber
// are reserved for gain/loss/warning semantics only — never decorative.
// Monospace is used for financial figures (prices, percentages, signal
// scores, timestamps); everything else — nav, headings, labels, body
// copy — is Inter. Radius stays small (4–6px) throughout; this should
// stay plain: spacing and type carry the hierarchy, not boxes.
// ============================================================

const K = {
  // Surfaces
  bg: "#090B0D",
  surface: "#111418",
  surfaceElevated: "#1A1F25",
  border: "#252A31",
  borderStrong: "#3A414A",

  // Text
  text: "#F2F4F7",
  textSecondary: "#A9B0BA",
  textMuted: "#8D949F",

  // Interactive accent — the only accent used for selection, links,
  // active nav, primary buttons, focus states, and neutral chart series.
  accent: "#6E9BF2",
  accentSoft: "#6E9BF21A", // ~10% — tinted backgrounds for active/selected states
  accentBorder: "#6E9BF24D", // ~30% — borders on accent-tinted callouts

  // Semantic — reserved for gain/loss/caution, never used decoratively
  positive: "#3FB88A",
  negative: "#F0686C",
  warning: "#D9A544",

  // Fonts
  fontUI: "'Inter', ui-sans-serif, system-ui, -apple-system, sans-serif",
  fontMono: "'IBM Plex Mono', ui-monospace, 'SF Mono', Menlo, monospace",
};

// Spacing scale — 4 / 8 / 12 / 16 / 24 / 32 / 40 / 48. Used throughout
// instead of arbitrary one-off pixel values.
const SP = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32, xxxl: 40, huge: 48 };

// Kept small deliberately (4–6px) — no 8–20px "modern SaaS card" radii.
const RADIUS = { sm: 4, md: 6, lg: 6 };

const REGIME_LABELS = { calm: "Calm", stress: "Stress", crisis: "Crisis", fragmented: "Fragmented" };
export { K, SP, RADIUS, REGIME_LABELS };
