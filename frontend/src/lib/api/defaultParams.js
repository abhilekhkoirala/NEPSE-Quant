// Mirrors backend/src/config/constants.js DEFAULT_PARAMS — kept in sync
// manually since there's no shared package between frontend/backend yet.
// The backend is the source of truth (POST /api/backtests falls back to
// its own copy if the frontend ever sends nothing), this is just the
// initial value for the Parameters panel sliders.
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
  bearFloor: 0.25,
  cashYield: 0.0,
};

export { DEFAULT_PARAMS };
