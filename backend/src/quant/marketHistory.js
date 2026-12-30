// Display-only view of the benchmark over the last `days` sessions, with the
// regime that was in force on each one. Reads results the pipeline already
// produced — nothing here feeds back into signals, weights or the backtest.
//
// returns[t] is the move from dates[t] to dates[t + 1], so the level after
// return t belongs to dates[t + 1]. `lastLevel` is the latest index close;
// without it the series is rebased to 100 at the start of the window.
import { buildRegimeMap } from "./regime.js";

// Equal-weight path of each sector over the same window as the index, starting
// at 1. Drawn as the faint ridges behind the index line; only the shape is used.
function buildSectorPaths({ returns, sectors, sectorNames }, days = 252) {
  const nD = returns?.[0]?.length || 0;
  if (nD < 2 || !sectorNames?.length) return [];
  const from = Math.max(0, nD - days);
  return sectorNames.map((name, s) => {
    const rows = returns.filter((_, i) => sectors[i] === s);
    let sum = 0;
    const path = [];
    for (let t = from; t < nD; t++) {
      let acc = 0, n = 0;
      for (const row of rows) if (Number.isFinite(row[t])) { acc += row[t]; n++; }
      if (n) sum += acc / n;
      path.push(+Math.exp(sum).toFixed(4));
    }
    return { name, count: rows.length, path };
  }).filter(s => s.count >= 3).map(({ name, path }) => ({ name, path }));
}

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

    // The run's first return is realised on dates[start + 1]. A final reading taken
  // after the last close (regime.js) can still switch the regime as of today.
  const latest = regimeSeries?.[regimeSeries.length - 1];
  const switchedToday = latest?.day === nD && latest.regime !== current;
  return { label, rebased: !hasLevel, points, currentRegimeSince: dates?.[switchedToday ? nD : start + 1] ?? null };
}

export { buildMarketHistory, buildSectorPaths };
