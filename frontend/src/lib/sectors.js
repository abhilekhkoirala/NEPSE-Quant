const PLURAL = {
  "Commercial Bank": "Banks", "Development Bank": "Development banks", Finance: "Finance companies",
  Hydropower: "Hydropower stocks", "Life Insurance": "Life insurers", "Non-Life Insurance": "Non-life insurers",
  Microfinance: "Microfinance stocks", "Hotels & Tourism": "Hotels", Investment: "Investment companies",
};
// Short enough to sit beside the dots on a phone.
const SHORT = {
  "Commercial Bank": "Banks", "Development Bank": "Dev. banks", Finance: "Finance", Hydropower: "Hydro",
  "Life Insurance": "Life ins.", "Non-Life Insurance": "Non-life", Microfinance: "Microfin.",
  Manufacturing: "Manuf.", "Hotels & Tourism": "Hotels", Investment: "Invest.",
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

// Average correlation between every pair of sectors, and inside each sector.
// Starts with the sector whose stocks move together most, then keeps the next
// most similar one, so alike sectors sit side by side.
function sectorGrid({ tickers, corr, signalData }) {
  const n = tickers.length;
  const sectorOf = Object.fromEntries(signalData.map(d => [d.ticker, d.sector]));
  const groups = {};
  tickers.forEach((t, i) => { if (sectorOf[t]) (groups[sectorOf[t]] ||= []).push(i); });
  const average = (a, b) => {
    let sum = 0, count = 0;
    for (const i of a) for (const j of b) if (i !== j) { sum += corr[i * n + j]; count++; }
    return count ? sum / count : 0;
  };
  const left = Object.entries(groups).filter(([, m]) => m.length >= MIN_STOCKS)
    .map(([sector, members]) => ({ name: PLURAL[sector] || `${sector} stocks`, short: SHORT[sector] || sector, members, inside: average(members, members) }))
    .sort((a, b) => b.inside - a.inside);
  const order = left.splice(0, 1);
  while (left.length) {
    const near = s => order.reduce((sum, o) => sum + average(o.members, s.members), 0);
    left.sort((a, b) => near(b) - near(a));
    order.push(left.shift());
  }
  return order.map((a, i) => ({
    name: a.name, short: a.short,
    cells: order.slice(0, i + 1).map(b => ({ name: b.name, value: average(a.members, b.members) })),
  }));
}

export { sectorCorrelation, sectorGrid };
