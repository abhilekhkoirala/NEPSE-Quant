import { K, ROW } from "../../components/common/theme.js";
import { SL } from "../../components/layout/Panel.jsx";

// The four limits the pipeline multiplies together (scaleParts, computed in
// backend/src/services/pipelineService.js).
function ExposurePanel({ result }) {
  const s = result.scaleParts;
  if (!s) return null;
  const pct = v => `${Math.round(v * 100)}%`;
  const tg = result.trendGateState;
  const rows = [
    ["Market regime", s.regime],
    [tg?.maLen > 0 ? `Index trend, ${Math.abs(tg.pctVsMA).toFixed(1)}% ${tg.pctVsMA >= 0 ? "above" : "below"} its ${tg.maLen}-day average` : "Index trend, switched off", s.trend],
    ["News", s.news],
    ["NRB policy", s.nrb],
  ];
  return (
    <div>
      <SL>Why the limit on shares is {pct(result.combinedScale ?? 0)}</SL>
      {rows.map(([label, v]) => (
        <div key={label} style={{ ...ROW, gap: 16 }}><span style={{ color: K.textSecondary }}>{label}</span><span style={{ fontFamily: K.fontMono }}>{pct(v)}</span></div>
      ))}
      <p className="note">The model multiplies these four limits. Any one at 0% keeps it in cash.</p>
    </div>
  );
}

export { ExposurePanel };
