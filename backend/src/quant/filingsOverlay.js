// LIVE-ONLY corporate-filing catalyst overlay and NRB macro regime modifier.
// Consumes point-in-time structured JSON produced by backend/ml/extract_features.py
// (Inkling-2 or deterministic offline fallback).
//
// IMPORTANT: Never call inside historical walkForward() to guarantee zero lookahead bias!

function _isStale(dateStr, maxAgeDays, nowMs = Date.now()) {
  if (!dateStr || typeof dateStr !== "string") return false; // caller handles missing date per field
  const parsed = Date.parse(dateStr.slice(0, 10));
  if (!Number.isFinite(parsed)) return true;
  return (nowMs - parsed) > maxAgeDays * 86400000;
}

function filingCatalystOverlay(tickers, filingFeatures, { maxAgeDays = 30, nowMs = Date.now() } = {}) {
  const nS = tickers?.length || 0;
  const adj = new Array(nS).fill(0);
  if (!filingFeatures || typeof filingFeatures !== "object") return adj;

  // M10: Expire stale filing feature snapshots
  const snapDate = filingFeatures.date || filingFeatures.extracted_at;
  if (snapDate && _isStale(snapDate, maxAgeDays, nowMs)) return adj;

  const table = filingFeatures.bySymbol || {};
  for (let i = 0; i < nS; i++) {
    const rec = table[tickers[i]];
    if (!rec || typeof rec !== "object") continue;

    // Expire individual stale corporate notices (M10)
    const recDate = rec.published_at || rec.date;
    if (recDate && _isStale(recDate, maxAgeDays, nowMs)) continue;

    let score = Number.isFinite(rec.catalyst_score) ? rec.catalyst_score : 0;
    // Asymmetric supply-shock / dilution penalty applied ONCE here (N6: extract_features
    // keeps right-share base score at -0.20 without pre-applying dilution_pressure).
    if (rec.lockin_expiry_warning) score = Math.min(score, -0.55);
    if (Number.isFinite(rec.dilution_pressure) && rec.dilution_pressure > 0.3) {
      score -= 0.25 * Math.min(1, rec.dilution_pressure);
    }
    adj[i] = Math.max(-0.85, Math.min(0.65, score));
  }
  return adj;
}

function computeNrbMacroScale(filingFeatures, { maxAgeDays = 120, nowMs = Date.now() } = {}) {
  const fallback = {
    scale: 1.0,
    stance: "neutral",
    marginStance: "neutral",
    policyRatePct: null,
    interbankRatePct: null,
    bankRatePct: null,
    summary: "No NRB monetary policy filing loaded yet.",
    citedSignals: [],
    sourceTitle: null,
    sourceUrl: null,
    extractor: "none",
    stale: false,
  };
  const m = filingFeatures?.nrbMacro;
  if (!m || typeof m !== "object") return fallback;

  const docDate = m.published_at || filingFeatures.date || filingFeatures.extracted_at;
  if (docDate && _isStale(docDate, maxAgeDays, nowMs)) {
    return { ...fallback, stale: true, summary: "NRB monetary policy snapshot expired — reverting to neutral scale." };
  }

  const rawScale = Number(m.macro_exposure_scale);
  const scale = Number.isFinite(rawScale) ? Math.max(0.75, Math.min(1.0, rawScale)) : 1.0;
  return {
    scale: +scale.toFixed(3),
    stance: m.stance || "neutral",
    marginStance: m.margin_lending_stance || "neutral",
    policyRatePct: Number.isFinite(m.policy_rate_pct) ? m.policy_rate_pct : null,
    interbankRatePct: Number.isFinite(m.interbank_rate_pct) ? m.interbank_rate_pct : null,
    bankRatePct: Number.isFinite(m.bank_rate_pct) ? m.bank_rate_pct : null,
    summary: m.summary || fallback.summary,
    citedSignals: Array.isArray(m.cited_signals) ? m.cited_signals : [],
    sourceTitle: m.source_title || null,
    sourceUrl: m.source_url || null,
    extractor: m.extractor || filingFeatures.extractor_mode || "deterministic",
    stale: false,
  };
}

export { filingCatalystOverlay, computeNrbMacroScale };
