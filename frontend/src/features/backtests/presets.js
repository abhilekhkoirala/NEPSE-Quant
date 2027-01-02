// The three risk levels offered on the Backtest page. Each sets these
// parameters and leaves the others as they are.
const PRESETS = [
  { id: "preserve", label: "Preserve", params: { topN: 24, trendMA: 50, bearFloor: 0.0, emb: 60, crisisScale: 0.25, stressScale: 0.85, ddFloor: 0.18, stopLoss: 0.22, momBlend: 0.40, maxPos: 0.12, targetVol: 0.22 } },
  { id: "balanced", label: "Balanced", params: { topN: 18, trendMA: 50, bearFloor: 0.25, emb: 60, crisisScale: 0.45, stressScale: 0.95, ddFloor: 0.25, stopLoss: 0.28, momBlend: 0.55, maxPos: 0.15, targetVol: 0.30 } },
  { id: "growth", label: "Growth", params: { topN: 18, trendMA: 0, bearFloor: 0.0, emb: 60, crisisScale: 0.65, stressScale: 1.0, ddFloor: 0.35, stopLoss: 0.30, momBlend: 0.60, maxPos: 0.15, targetVol: 0.35 } },
];
const presetOf = params => PRESETS.find(p => Object.entries(p.params).every(([k, v]) => params[k] === v))?.id ?? null;

export { PRESETS, presetOf };
