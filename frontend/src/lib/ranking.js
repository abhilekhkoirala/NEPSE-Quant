// Previous rank of each stock, from the signals of the last run. signalData is
// already sorted by signal, so its order is the current rank. Returns {} on the
// first run, when there is nothing to compare with.
function previousRanks(prevSignals) {
  const entries = Object.entries(prevSignals || {}).filter(([, v]) => Number.isFinite(v));
  return Object.fromEntries(entries.sort((a, b) => b[1] - a[1]).map(([t], i) => [t, i + 1]));
}

function rankStocks(result) {
  const prev = previousRanks(result.prevSignals);
  return result.signalData.map((d, i) => ({ ...d, rank: i + 1, prevRank: prev[d.ticker] ?? null }));
}

function moveText(d, topN) {
  if (d.prevRank == null || d.prevRank === d.rank) return "";
  if (d.rank <= topN && d.prevRank > topN) return `new in the top ${topN}`;
  return d.prevRank > d.rank ? `up ${d.prevRank - d.rank}` : `down ${d.rank - d.prevRank}`;
}

export { rankStocks, moveText };
