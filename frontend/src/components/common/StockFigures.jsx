import { K } from "./theme.js";

const FACTORS = [["near52w", "Near 52-week high"], ["lowVol", "Low volatility"], ["sectorMom", "Sector momentum"], ["topo", "Similar stocks"]];
const signed = (v, d) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(d)}`;
const minus = text => text.replace("-", "−");
const fixed = (v, unit = "") => (Number.isFinite(v) ? `${minus(v.toFixed(1))}${unit}` : "—");

// The same wording for these numbers wherever a stock is shown.
const weightText = v => (Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : "—");
const changeText = v => (Number.isFinite(v) ? `${signed(v * 100, 1)}%` : "—");
// A company that lost money has no meaningful price to earnings.
const peText = f => ((Number.isFinite(f?.eps) && f.eps <= 0) || (Number.isFinite(f?.pe) && f.pe <= 0) ? "Loss" : fixed(f?.pe));
const pbText = f => fixed(f?.pb);
const roeText = f => fixed(f?.roe, "%");
const epsText = f => (Number.isFinite(f?.eps) ? `Rs. ${minus(f.eps.toFixed(1))}` : "—");

// Large numbers with their names under them, two to a row.
function Figures({ items }) {
  return (
    <div className="figures">
      {items.map(([name, value]) => (
        <div key={name}><div className="figure-lg">{value}</div><span className="secondary">{name}</span></div>
      ))}
    </div>
  );
}

function FactorBars({ factors }) {
  if (!factors) return null;
  const max = Math.max(...FACTORS.map(([k]) => Math.abs(factors[k] ?? 0)), 1e-6);
  return (<>
    {FACTORS.map(([k, label]) => {
      const v = factors[k] ?? 0;
      const w = (Math.abs(v) / max) * 50;
      return (
        <div key={k} className="factor-row">
          <span>{label}</span>
          <span className="factor-track"><span style={{ left: v >= 0 ? "50%" : `${50 - w}%`, width: `${w}%`, background: v >= 0 ? K.accent : K.textMuted }} /></span>
          <span className="mono right">{signed(v, 2)}</span>
        </div>
      );
    })}
    <p className="note" style={{ fontSize: 13 }}>Right of the line pulls the rank up, left pulls it down.</p>
  </>);
}

export { Figures, FactorBars, weightText, changeText, peText, pbText, roeText, epsText };
