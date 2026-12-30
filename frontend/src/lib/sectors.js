const PLURAL = {
  "Commercial Bank": "Banks", "Development Bank": "Development banks", Finance: "Finance companies",
  Hydropower: "Hydropower stocks", "Life Insurance": "Life insurers", "Non-Life Insurance": "Non-life insurers",
  Microfinance: "Microfinance stocks", "Hotels & Tourism": "Hotels", Investment: "Investment companies",
};
const MIN_STOCKS = 5;

// Which sector's stocks move together most, and which sector moves least like
// the rest of the market. Averages of the correlation matrix, nothing modelled.
function sectorCorrelation({ tickers, corr, signalData }) {
  const n = tickers.length;
  const sectorOf = Object.fromEntries(signalData.map(d => [d.ticker, d.sector]));
  const groups = {};
  tickers.forEach((t, i) => { if (sectorOf[t]) (groups[sectorOf[t]] ||= []).push(i); });
  const stats = Object.entries(groups).filter(([, m]) => m.length >= MIN_STOCKS).map(([sector, m]) => {
    const own = new Set(m);
    let inside = 0, insideN = 0, outside = 0, outsideN = 0;
    for (const i of m) for (let j = 0; j < n; j++) {
      if (i === j) continue;
      if (own.has(j)) { inside += corr[i * n + j]; insideN++; } else { outside += corr[i * n + j]; outsideN++; }
    }
    return { name: PLURAL[sector] || `${sector} stocks`, inside: inside / insideN, outside: outsideN ? outside / outsideN : 0 };
  });
  if (stats.length < 2) return null;
  return {
    closest: stats.reduce((a, b) => b.inside > a.inside ? b : a),
    apart: stats.reduce((a, b) => b.outside < a.outside ? b : a),
  };
}

export { sectorCorrelation };
