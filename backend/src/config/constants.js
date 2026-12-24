// Centralised tuning constants for the quant engine.
// Moved from src/App.jsx (frontend) — values unchanged, do not edit casually.
// These were previously scattered as inline magic numbers. Change them here only.
const EWMA_LAMBDA = 0.94;  // EWMA decay factor for correlation estimation
const REV_BLEND   = 0.12;  // base prior weight of 5-day reversion (adapted dynamically by trailing IC)
const CGT_SHORT_TERM_RATE = 0.075, CGT_LONG_TERM_RATE = 0.05;


// Default backtest/signal parameters (calibrated for NEPSE ±10% limits, ~0.90% round-trip fees,
// concentrated Top-18 ordinary-equity holdings with 2x rank-buffer hysteresis & SMA(50) anti-whipsaw trend gate).
const DEFAULT_PARAMS = {
  diffAlpha: 0.15,
  diffSteps: 8,
  win: 180,
  emb: 60,
  txCost: 0.0045,
  momBlend: 0.55,
  crisisScale: 0.45,
  stressScale: 0.95,
  ddFloor: 0.25,
  stopLoss: 0.28,
  maxPos: 0.15,
  targetVol: 0.30,
  topN: 18,
  trendMA: 50,
  bearFloor: 0.0,
  cashYield: 0.0,
};

// Default sector names used by the synthetic data generator and as the
// fallback sector list when no sectors CSV is available. Moved from
// src/App.jsx (FALLBACK_SEC_NAMES) — the frontend keeps its own copy for
// sector-color palette indexing (a presentation concern), this is the data
// value the fallback path actually generates.
const FALLBACK_SEC_NAMES = ["Commercial Bank", "Finance", "Hydropower", "Non-Life Insurance", "Other"];

export { EWMA_LAMBDA, REV_BLEND, CGT_SHORT_TERM_RATE, CGT_LONG_TERM_RATE, DEFAULT_PARAMS, FALLBACK_SEC_NAMES };
