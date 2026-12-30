// Display-only view of the benchmark over the last `days` sessions, with the
// regime that was in force on each one. Reads results the pipeline already
// produced — nothing here feeds back into signals, weights or the backtest.
//
// returns[t] is the move from dates[t] to dates[t + 1], so the level after
// return t belongs to dates[t + 1]. `lastLevel` is the latest index close;
// without it the series is rebased to 100 at the start of the window.
import { buildRegimeMap } from "./regime.js";

function buildMarketHistory({ benchmarkSeries, dates, regimeSeries, lastLevel = null, label = "NEPSE Index" }, days = 252) {
  const nD = benchmarkSeries?.length || 0;
  if (nD < 2) return null;
  const from = Math.max(0, nD - days);
  const regimeMap = buildRegimeMap(regimeSeries || [], nD);

  const cum = [];
  let sum = 0;
  for (let t = from; t < nD; t++) {
    const r = benchmarkSeries[t];
    if (Number.isFinite(r)) sum += r;
    cum.push(sum);
  }
  const hasLevel = Number.isFinite(lastLevel) && lastLevel > 0;
  const points = cum.map((c, k) => ({
    date: dates?.[from + k + 1] ?? null,
    level: +(hasLevel ? lastLevel * Math.exp(c - sum) : 100 * Math.exp(c)).toFixed(2),
    regime: regimeMap[from + k],
  }));

  // First session of the current unbroken regime run, over the full history.
  const current = regimeMap[nD - 1];
  let start = nD - 1;
  while (start > 0 && regimeMap[start - 1] === current) start--;

  return { label, rebased: !hasLevel, points, currentRegimeSince: dates?.[start] ?? null };
}

export { buildMarketHistory };
