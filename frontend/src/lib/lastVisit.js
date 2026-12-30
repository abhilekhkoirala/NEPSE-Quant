import { rankStocks } from "./ranking.js";

// The market view from the last successful load, kept in this browser so the
// loading screen has something real to show. Market data only: holdings and
// trades are never stored here.
const KEY = "nepsequant.lastVisit.v1";

function saveLastVisit(result) {
  if (!result?.asOfDate || !(result.market?.points?.length > 1)) return;
  const top = rankStocks(result).slice(0, 12).map(({ ticker, rank, prevRank }) => (
    { ticker, rank, prevRank, price: result.lastPriceByTicker?.[ticker] ?? null }
  ));
  try {
    localStorage.setItem(KEY, JSON.stringify({
      asOfDate: result.asOfDate, regime: result.lastRegime, topN: result.params?.topN ?? 18, market: result.market, top,
    }));
  } catch { /* storage is full or blocked: the next load shows the page outline */ }
}

function readLastVisit() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY));
    const ok = v?.asOfDate && v.market?.points?.length > 1 && v.market.points.every(p => Number.isFinite(p.level)) && Array.isArray(v.top);
    return ok ? v : null;
  } catch {
    return null;
  }
}

export { saveLastVisit, readLastVisit };
