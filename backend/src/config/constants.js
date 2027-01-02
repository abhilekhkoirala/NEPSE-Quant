// Centralised tuning constants for the quant engine.
const EWMA_LAMBDA = 0.94;  // EWMA decay factor for correlation estimation

// NEPSE resident individual Capital Gains Tax (CGT) rates effective 22 Sept 2026
// (Nepal Gazette Vol. 76, Extraordinary Issue 40, Bhadra 31, 2083 B.S.):
//   - Short-term (<= 365 days): 5.0%
//   - Long-term  (>  365 days): 3.75%
// Historical schedule handled by `getCgtRates(dateStr, investorType)` below (C9).
const CGT_SHORT_TERM_RATE = 0.05;
const CGT_LONG_TERM_RATE  = 0.0375;
const CGT_INSTITUTIONAL_RATE = 0.10;
const RISK_FREE_RATE = 0.03; // Approximate Nepal 91-day T-bill annualized rate for Sharpe (M7)

// Dated NEPSE CGT schedule for resident individuals & institutions (C9)
function getCgtRates(dateStr = null, investorType = "individual") {
  if (investorType === "institutional") {
    return { shortTerm: CGT_INSTITUTIONAL_RATE, longTerm: CGT_INSTITUTIONAL_RATE };
  }
  const d = typeof dateStr === "string" && dateStr.length >= 10 ? dateStr.slice(0, 10) : null;
  if (!d || d >= "2026-09-22") {
    // Bhadra 31, 2083 Gazette (effective 22 Sept 2026)
    return { shortTerm: CGT_SHORT_TERM_RATE, longTerm: CGT_LONG_TERM_RATE };
  }
  if (d >= "2026-07-17") {
    // FY 2083/84 initial budget window (17 July – 21 Sept 2026)
    return { shortTerm: 0.10, longTerm: 0.075 };
  }
  // Prior FY 2078/79 – FY 2082/83 rates (16 July 2021 – 16 July 2026)
  return { shortTerm: 0.075, longTerm: 0.05 };
}

// NEPSE daily price circuit limit changed from ±10% to ±15% on 2026-04-20 (M2, N10).
const NEPSE_15PCT_LIMIT_DATE = "2026-04-20";

// Default backtest/signal parameters (calibrated for NEPSE ±10%/±15% limits, ~0.90% round-trip fees,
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
  bearFloor: 0.25, // share of the normal position kept while the index is below its average (0 = all cash)
  cashYield: 0.0,
};

const FALLBACK_SEC_NAMES = ["Commercial Bank", "Finance", "Hydropower", "Non-Life Insurance", "Other"];

export {
  EWMA_LAMBDA,
  CGT_SHORT_TERM_RATE,
  CGT_LONG_TERM_RATE,
  CGT_INSTITUTIONAL_RATE,
  RISK_FREE_RATE,
  NEPSE_15PCT_LIMIT_DATE,
  getCgtRates,
  DEFAULT_PARAMS,
  FALLBACK_SEC_NAMES,
};
