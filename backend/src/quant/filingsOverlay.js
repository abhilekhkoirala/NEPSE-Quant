// LIVE-ONLY corporate-filing catalyst overlay and NRB macro regime modifier.
// Consumes point-in-time structured JSON produced by backend/ml/extract_features.py
// (Inkling-2 or deterministic offline fallback).
//
// IMPORTANT: Never call inside historical walkForward() to guarantee zero lookahead bias!

function _isStale(dateStr, maxAgeDays, nowMs = Date.now()) {
  if (!dateStr || typeof dateStr !== "string") return true; // M10: undated records do NOT stay fresh forever
  const parsed = Date.parse(dateStr.slice(0, 10));
  if (!Number.isFinite(parsed)) return true;
  return (nowMs - parsed) > maxAgeDays * 86400000;
}

// True when a per-ticker filing record is recent enough to act on or display.
function isFreshFilingRecord(rec, { maxAgeDays = 30, nowMs = Date.now() } = {}) {
  if (!rec || typeof rec !== "object") return false;
  // M10: Use only the record's own dates (never fall back to scrape date)
  return !_isStale(rec.published_at || rec.date || rec.first_seen_at, maxAgeDays, nowMs);
}

function filingCatalystOverlay(tickers, filingFeatures, { maxAgeDays = 30, nowMs = Date.now() } = {}) {
  const nS = tickers?.length || 0;
  const adj = new Array(nS).fill(0);
  if (!filingFeatures || typeof filingFeatures !== "object") return adj;

  const snapDate = filingFeatures.date || filingFeatures.extracted_at;
  if (snapDate && _isStale(snapDate, maxAgeDays, nowMs)) return adj;

  const table = filingFeatures.bySymbol || {};
  for (let i = 0; i < nS; i++) {
    const rec = table[tickers[i]];
    if (!isFreshFilingRecord(rec, { maxAgeDays, nowMs })) continue;

    let score = Number.isFinite(rec.catalyst_score) ? rec.catalyst_score : 0;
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

  // M10: Check document's own published_at / first_seen_at (not the rotating daily scrape date)
  const docDate = m.published_at || m.first_seen_at;
  if (_isStale(docDate, maxAgeDays, nowMs)) {
    return { ...fallback, stale: true, summary: "NRB monetary policy snapshot undated or expired — reverting to neutral scale." };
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

export { isFreshFilingRecord, filingCatalystOverlay, computeNrbMacroScale };
