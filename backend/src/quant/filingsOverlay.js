// LIVE-ONLY corporate-filing catalyst overlay and NRB macro regime modifier.
// Consumes point-in-time structured JSON produced by backend/ml/extract_features.py
// (Inkling-2 or deterministic offline fallback).
//
// IMPORTANT: Never call inside historical walkForward() to guarantee zero lookahead bias!

function filingCatalystOverlay(tickers, filingFeatures) {
  const nS = tickers?.length || 0;
  const adj = new Array(nS).fill(0);
  if (!filingFeatures || typeof filingFeatures !== "object") return adj;

  const table = filingFeatures.bySymbol || {};
  for (let i = 0; i < nS; i++) {
    const rec = table[tickers[i]];
    if (!rec || typeof rec !== "object") continue;

    let score = Number.isFinite(rec.catalyst_score) ? rec.catalyst_score : 0;
    // Asymmetric supply-shock / dilution penalties on NEPSE
    if (rec.lockin_expiry_warning) score = Math.min(score, -0.55);
    if (Number.isFinite(rec.dilution_pressure) && rec.dilution_pressure > 0.3) {
      score -= 0.25 * Math.min(1, rec.dilution_pressure);
    }
    adj[i] = Math.max(-0.85, Math.min(0.65, score));
  }
  return adj;
}

function computeNrbMacroScale(filingFeatures) {
  const fallback = {
    scale: 1.0,
    stance: "neutral",
    marginStance: "neutral",
    policyRatePct: null,
    bankRatePct: null,
    summary: "No NRB monetary policy filing loaded yet.",
    citedSignals: [],
    sourceTitle: null,
    sourceUrl: null,
    extractor: "none",
  };
  const m = filingFeatures?.nrbMacro;
  if (!m || typeof m !== "object") return fallback;

  const rawScale = Number(m.macro_exposure_scale);
  const scale = Number.isFinite(rawScale) ? Math.max(0.75, Math.min(1.0, rawScale)) : 1.0;
  return {
    scale: +scale.toFixed(3),
    stance: m.stance || "neutral",
    marginStance: m.margin_lending_stance || "neutral",
    policyRatePct: Number.isFinite(m.policy_rate_pct) ? m.policy_rate_pct : null,
    bankRatePct: Number.isFinite(m.bank_rate_pct) ? m.bank_rate_pct : null,
    summary: m.summary || fallback.summary,
    citedSignals: Array.isArray(m.cited_signals) ? m.cited_signals : [],
    sourceTitle: m.source_title || null,
    sourceUrl: m.source_url || null,
    extractor: m.extractor || filingFeatures.extractor_mode || "deterministic",
  };
}

export { filingCatalystOverlay, computeNrbMacroScale };
