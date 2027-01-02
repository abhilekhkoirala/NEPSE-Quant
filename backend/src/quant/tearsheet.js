// Per-Stock Quantitative Tearsheet Builder
// =========================================
// Assembles a read-only, display-ready research dossier for a single NEPSE ticker:
//   - Plain-English thesis, setup badge, and explicit risk warnings
//   - 252-session price history (reconstructed cleanly from log returns + last price)
//   - Competitors Pulling Ahead (same-sector correlated peers) + NEPSE diversifiers
//   - Factor & overlay attribution, ERC target weight vs risk contribution %
//   - Fundamentals, per-ticker corporate filing timeline, and recent news

import { getStockPicks } from "./stockPicker.js";
import { buildShrunkCov, ercShrinkage } from "./portfolioWeights.js";

function _reconstructPriceHistory(returnsRow, lastPrice, dates, maxDays = 252) {
  if (!returnsRow || !Number.isFinite(lastPrice) || lastPrice <= 0) return [];
  const nD = returnsRow.length;
  // Start at the first real return: a recent IPO has no price before it listed
  const firstReal = returnsRow.findIndex(r => Number.isFinite(r));
  if (firstReal === -1) return [];
  const from = Math.max(firstReal, nD - maxDays);
  const cum = [];
  let sum = 0;
  for (let d = from; d < nD; d++) {
    const r = returnsRow[d];
    if (Number.isFinite(r)) sum += r;
    cum.push(sum);
  }
  return cum.map((c, k) => ({
    date: dates?.[from + k + 1] ?? null,
    price: +(lastPrice * Math.exp(c - sum)).toFixed(2),
  }));
}

// Each held stock's share of portfolio risk (%), from the same shrunk covariance
// that sized the positions (portfolioWeights.js).
function _computeRiskShares(rawWeights, corrFlat, vols, nS, shrinkage = 0.25) {
  const held = [];
  for (let i = 0; i < nS; i++) {
    if ((rawWeights?.[i] ?? 0) > 1e-6) held.push(i);
  }
  if (held.length === 0 || !corrFlat || !vols) return {};
  const k = held.length;
  const wSum = held.reduce((a, i) => a + rawWeights[i], 0) || 1;
  const w = held.map(i => rawWeights[i] / wSum);
  const cov = buildShrunkCov(held, corrFlat, nS, vols, shrinkage);

  const contrib = w.map((wa, a) => {
    let sw = 0;
    for (let b = 0; b < k; b++) sw += cov[a * k + b] * w[b];
    return wa * sw;
  });
  const portVar = contrib.reduce((a, b) => a + b, 0);
  if (portVar <= 1e-12) return {};
  return Object.fromEntries(held.map((i, a) => [i, +((contrib[a] / portVar) * 100).toFixed(1)]));
}

const CLOSEST = 6;

function buildStockTearsheet(rawTicker, result, filingFeatures = null, newsItems = []) {
  const ticker = String(rawTicker || "").toUpperCase();
  const idx = result.tickers.indexOf(ticker);
  if (idx === -1) return null;

  const rankIdx = result.signalData.findIndex(d => d.ticker === ticker);
  const sig = rankIdx !== -1 ? result.signalData[rankIdx] : null;
  if (!sig) return null;

  const picks = getStockPicks(result);
  const allPickCards = [...picks.catchUp, ...picks.leaders, ...picks.catalysts, ...picks.cautions];
  const matchedPick = allPickCards.find(p => p.ticker === ticker) || null;
  const peerInfo = picks.peerByTicker[ticker] || {};
  const secInfo = picks.sectorRankings.find(s => s.sector === sig.sector) || null;

  const nS = result.tickers.length;
  const riskShares = _computeRiskShares(result.rawWeights, result.corr, result.vols, nS, ercShrinkage(result.lastRegime));
  const volAnn = Number.isFinite(result.vols?.[idx]) ? +(result.vols[idx] * Math.sqrt(252) * 100).toFixed(1) : null;
  const beta = Number.isFinite(result.betas?.[idx]) ? +result.betas[idx].toFixed(2) : null;

  // Every other liquid stock by correlation: the lowest are the diversifiers,
  // and the highest are the closest, whatever sector they are in.
  const closest = [];
  const rankByTicker = Object.fromEntries(result.signalData.map((d, i) => [d.ticker, i + 1]));
  const diversifiers = [];
  if (result.corr && result.corr.length === nS * nS) {
    for (let j = 0; j < nS; j++) {
      if (j === idx) continue;
      if (result.liquidMask && !result.liquidMask[j]) continue;
      const c = result.corr[idx * nS + j];
      if (!Number.isFinite(c)) continue;
      diversifiers.push({
        ticker: result.tickers[j],
        sector: result.sectorNames[result.sectors[j]] ?? "Other",
        corr: +c.toFixed(2),
        rank: rankByTicker[result.tickers[j]] ?? null,
      });
    }
    diversifiers.sort((a, b) => a.corr - b.corr);
    closest.push(...diversifiers.slice(-CLOSEST).reverse());
  }

  // Per-ticker corporate filing timeline from announcementsExtracted
  const filings = (filingFeatures?.announcementsExtracted || [])
    .filter(a => Array.isArray(a.tickers) && a.tickers.includes(ticker))
    .slice(-12)
    .reverse()
    .map(a => ({
      id: a.id || null,
      title: a.title || a.summary || "",
      catalystType: a.catalyst_type || "other",
      score: a.catalyst_score ?? 0,
      bonusPct: a.bonus_pct ?? null,
      cashDivPct: a.cash_div_pct ?? null,
      rightShareRatio: a.right_share_ratio ?? null,
      lockinWarning: Boolean(a.lockin_expiry_warning),
      dilutionPressure: a.dilution_pressure ?? 0,
      summary: a.summary || "",
      date: a.published_at || a.date || (a.first_seen_at ? String(a.first_seen_at).slice(0, 10) : null),
      sourceUrl: a.source_url || null,
      extractor: a.extractor || "deterministic",
    }));

  // Recent 14-day ticker-tagged news
  const cutoff = new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 10);
  const recentNews = (newsItems || [])
    .filter(n => Array.isArray(n.tickers_mentioned) && n.tickers_mentioned.includes(ticker) && (!n.date || n.date >= cutoff))
    .slice(0, 8)
    .map(n => ({
      title: n.title || "",
      source: n.source || "",
      date: n.date || null,
      sentiment: n.sentiment_hint || "neutral",
      url: n.url || n.link || null,
    }));

  const priceHistory = _reconstructPriceHistory(result.returns[idx], result.lastPrices?.[idx], result.dates, 252);

  // Fallback thesis when stock wasn't in one of the top pick buckets
  const setup = matchedPick?.setup || (rankIdx < (result.params?.topN ?? 18) ? "Top Leader" : "Ranked");
  const why = matchedPick?.why || (
    `${ticker} ranks #${rankIdx + 1} of ${result.signalData.length} stocks in ${sig.sector}` +
    (secInfo ? ` (sector #${secInfo.rank} over 20 days)` : "") +
    `. Overall model signal is ${sig.signal >= 0 ? "+" : ""}${sig.signal.toFixed(2)}.`
  );
  const path60 = sig.sparkline60 || [];
  const risk = matchedPick?.risk || picks.marketGate.note;

  return {
    ticker,
    sector: sig.sector,
    sectorRank: secInfo?.rank ?? null,
    sectorRet20d: secInfo?.avg20 ?? null,
    asOfDate: picks.asOfDate,
    rank: rankIdx + 1,
    totalRanked: result.signalData.length,
    topN: result.params?.topN ?? 18,
    price: result.lastPrices?.[idx] ?? null,
    signal: +sig.signal.toFixed(3),
    prevSignal: result.prevSignals?.[ticker] ?? null,
    setup,
    short: matchedPick?.short || picks.standings[ticker],
    why,
    risk,
    marketGate: picks.marketGate,
    sizing: {
      liveWeight: sig.weight ?? 0,
      fullBullWeight: sig.fullBullWeight ?? sig.weight ?? 0,
      riskSharePct: riskShares[idx] ?? null,
      volAnnPct: volAnn,
      beta,
      liquidityPct: result.liquidityPct?.[idx] ?? null,
    },
    performance: {
      own20d: peerInfo.own20d ?? null,
      own60d: peerInfo.own60d ?? null,
      // The same 60-day change the Signals page shows.
      change60d: path60.length > 1 ? path60[path60.length - 1] / path60[0] - 1 : null,
      peerAvg20d: peerInfo.peerAvg20d ?? null,
      catchUpGap: peerInfo.catchUpGap ?? null,
    },
    factors: sig.factors || null,
    overlays: sig.overlays || null,
    fundamentals: sig.fundamentals || null,
    catalyst: sig.catalyst || null,
    // `path` is each peer's price shape over the same window, for the chart.
    competitors: (peerInfo.closestPeers || []).map(p => ({
      ...p,
      path: _reconstructPriceHistory(result.returns[result.tickers.indexOf(p.ticker)], 100, result.dates, 252).map(h => h.price),
    })),
    leadingPeers: peerInfo.leadingPeers || [],
    diversifiers: diversifiers.slice(0, 5),
    closest,
    priceHistory,
    filings,
    recentNews,
  };
}

export { buildStockTearsheet, _computeRiskShares };
