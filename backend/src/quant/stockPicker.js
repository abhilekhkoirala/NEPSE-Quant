// Plain-English NEPSE Stock Picker & Peer Catch-Up Engine
// =======================================================
// Turns Brain 1 (correlation graph, sector momentum, near-52w, low-vol, ERC)
// and Brain 2 (NRB macro & corporate filing catalysts) into actionable,
// human-readable setups:
//   - Top Leaders:   Highest-conviction overall ranked stocks
//   - Peer Catch-Up: Favored sector where correlated competitors pulled ahead
//                    while this healthy, liquid stock still has catch-up room
//   - Catalysts:     Healthy stocks with fresh positive corporate filings
//   - Cautions:      Traps to avoid (falling knives, red flags, lock-in, dilution)
//
// Strictly deterministic & read-only — never alters core Brain 1 weights.

function _cumRet(row, start, end) {
  if (!row || end <= start) return null;
  let sum = 0;
  let cnt = 0;
  const s = Math.max(0, start);
  const e = Math.min(row.length, end);
  for (let d = s; d < e; d++) {
    if (Number.isFinite(row[d])) {
      sum += row[d];
      cnt++;
    }
  }
  const minObs = Math.max(2, Math.floor((e - s) * 0.5));
  return cnt >= minObs ? Math.exp(sum) - 1 : null;
}

function _fmtPct(v, digits = 1) {
  if (!Number.isFinite(v)) return "—";
  const p = v * 100;
  return `${p >= 0 ? "+" : ""}${p.toFixed(digits)}%`;
}

function buildSectorRankings(result) {
  const { returns, sectors, sectorNames, nD, benchmarkSeries, liquidMask } = result;
  const bench20 = _cumRet(benchmarkSeries, nD - 20, nD);
  const bench60 = _cumRet(benchmarkSeries, nD - 60, nD);

  const buckets = sectorNames.map((name, idx) => ({
    sectorIdx: idx,
    sector: name,
    r20s: [],
    r60s: [],
  }));

  for (let i = 0; i < returns.length; i++) {
    if (liquidMask && !liquidMask[i]) continue;
    const sec = sectors[i];
    if (!buckets[sec]) continue;
    const r20 = _cumRet(returns[i], nD - 20, nD);
    const r60 = _cumRet(returns[i], nD - 60, nD);
    if (r20 != null) buckets[sec].r20s.push(r20);
    if (r60 != null) buckets[sec].r60s.push(r60);
  }

  const ranked = buckets
    .filter(b => b.r20s.length >= 2)
    .map(b => {
      const avg20 = b.r20s.reduce((a, x) => a + x, 0) / b.r20s.length;
      const avg60 = b.r60s.length ? b.r60s.reduce((a, x) => a + x, 0) / b.r60s.length : 0;
      const breadth20 = b.r20s.filter(x => x > 0).length / b.r20s.length;
      return {
        sector: b.sector,
        count: b.r20s.length,
        avg20: +avg20.toFixed(4),
        avg60: +avg60.toFixed(4),
        vsBench20: bench20 != null ? +(avg20 - bench20).toFixed(4) : null,
        vsBench60: bench60 != null ? +(avg60 - bench60).toFixed(4) : null,
        breadth20: +breadth20.toFixed(3),
      };
    })
    .sort((a, b) => b.avg20 - a.avg20)
    .map((row, idx) => ({ ...row, rank: idx + 1 }));

  return { bench20, bench60, rankings: ranked };
}

function analyzePeerCatchUp(result) {
  const { tickers, returns, sectors, sectorNames, corr, nD, liquidMask, signalData } = result;
  const nS = tickers.length;
  const rankByTicker = Object.fromEntries(signalData.map((d, idx) => [d.ticker, idx + 1]));
  const sigByTicker = Object.fromEntries(signalData.map(d => [d.ticker, d]));

  const r20 = new Array(nS);
  const r60 = new Array(nS);
  for (let i = 0; i < nS; i++) {
    r20[i] = _cumRet(returns[i], nD - 20, nD);
    r60[i] = _cumRet(returns[i], nD - 60, nD);
  }

  const byTicker = {};
  for (let i = 0; i < nS; i++) {
    const t = tickers[i];
    const own20 = r20[i];
    const own60 = r60[i];
    const sameSectorPeers = [];
    let wSum = 0;
    let rSum = 0;

    if (corr && corr.length === nS * nS) {
      for (let j = 0; j < nS; j++) {
        if (i === j || sectors[j] !== sectors[i]) continue;
        if (liquidMask && !liquidMask[j]) continue;
        const c = corr[i * nS + j];
        if (!Number.isFinite(c) || c < 0.20 || r20[j] == null) continue;
        wSum += c;
        rSum += c * r20[j];
        sameSectorPeers.push({
          ticker: tickers[j],
          sector: sectorNames[sectors[j]] ?? "Other",
          corr: +c.toFixed(2),
          ret20d: +r20[j].toFixed(4),
          ret60d: r60[j] != null ? +r60[j].toFixed(4) : null,
          rank: rankByTicker[tickers[j]] ?? null,
          signal: sigByTicker[tickers[j]]?.signal ?? null,
        });
      }
    }

    const peerAvg20 = wSum > 0 ? rSum / wSum : null;
    const catchUpGap = (peerAvg20 != null && own20 != null) ? peerAvg20 - own20 : null;
    const leadingPeers = sameSectorPeers
      .filter(p => own20 == null || p.ret20d > own20 + 0.005)
      .sort((a, b) => (b.ret20d - a.ret20d) || (b.corr - a.corr))
      .slice(0, 3);
    const closestPeers = [...sameSectorPeers]
      .sort((a, b) => b.corr - a.corr)
      .slice(0, 5);

    byTicker[t] = {
      own20d: own20 != null ? +own20.toFixed(4) : null,
      own60d: own60 != null ? +own60.toFixed(4) : null,
      peerAvg20d: peerAvg20 != null ? +peerAvg20.toFixed(4) : null,
      catchUpGap: catchUpGap != null ? +catchUpGap.toFixed(4) : null,
      peerCount: sameSectorPeers.length,
      leadingPeers,
      closestPeers,
    };
  }

  return byTicker;
}

function _hasFilingRedFlag(cat) {
  if (!cat) return false;
  const types = cat.types || [];
  return Boolean(cat.lockinWarning) || types.includes("red_flag") || (cat.dilutionPressure ?? 0) >= 0.45;
}

function _describeCatalyst(cat) {
  if (!cat) return null;
  if (cat.bonusPct && cat.cashDivPct) return `${cat.bonusPct}% bonus + ${cat.cashDivPct}% cash dividend`;
  if (cat.bonusPct) return `${cat.bonusPct}% bonus share`;
  if (cat.cashDivPct) return `${cat.cashDivPct}% cash dividend`;
  if (cat.rightShareRatio) return `${Math.round(cat.rightShareRatio * 100)}% right share`;
  if (cat.lockinWarning) return "promoter/local lock-in expiry";
  const t = (cat.types || [])[0];
  if (t === "financial_report") return "fresh financial report";
  if (t === "red_flag") return "regulatory/filing warning";
  if (t === "dividend") return "dividend announcement";
  return null;
}

// Factor strength as a plain z-score. d.factors holds z * blend weight, and the
// weights adapt over time, so fixed cut-offs on it would drift.
function _z(d, name) {
  return d.factorZ?.[name] ?? 0;
}
const NEAR_HIGH_Z = 0.45;
const STEADY_Z = 0.60;

// Why the model holds little or nothing, matching what the index is actually doing. It
// can be above its average and still wait for the 3-day confirmation.
function _describeCashMode({ trendState, pctVsMA, trendMA, regime }) {
  if (trendState !== "bear" || !Number.isFinite(pctVsMA)) return `The model is in cash (${regime} market)`;
  const pct = Math.abs(pctVsMA).toFixed(1);
  return pctVsMA >= 0
    ? `NEPSE is ${pct}% above its ${trendMA}-day average, but the uptrend is not confirmed yet`
    : `NEPSE is ${pct}% below its ${trendMA}-day average`;
}

// One short sentence for the Today page. The full reasoning stays in `why`.
function _capitalise(s) { return s ? s[0].toUpperCase() + s.slice(1) : s; }

function _shortReason(setup, d, peer, reasons, sectorRank) {
  const cat = _describeCatalyst(d.catalyst);
  if (setup === "Caution") return `${_capitalise(reasons[0])}.`;
  if (setup === "Catalyst") return cat ? `Recent ${cat}.` : "Recent positive filing.";
  if (setup === "Peer Catch-Up") {
    const names = peer.leadingPeers.slice(0, 2).map(p => p.ticker).join(" and ");
    return `${names} ${peer.leadingPeers.length > 1 ? "have" : "has"} moved first. It trails similar stocks by ${(peer.catchUpGap * 100).toFixed(1)} points.`;
  }
  const high = _z(d, "near52w") > NEAR_HIGH_Z, steady = _z(d, "lowVol") > STEADY_Z;
  const where = sectorRank === 1 ? " in the strongest sector" : sectorRank != null && sectorRank <= 3 ? " in a strong sector" : "";
  const base = high ? `Near its yearly high${where || (steady ? ", with small daily moves" : "")}`
    : steady ? `Small daily moves${where}` : `Strong overall score${where}`;
  return cat && (d.catalyst?.score ?? 0) > 0 ? `${base}, plus a ${cat}.` : `${base}.`;
}

// One short sentence for any stock in the ranking, strong or weak. Same wording
// and cut-offs as the picks, so a stock reads the same on every page.
function _standing(d, rank, total, sectorRank, sectorCount) {
  if (d.signal === 0) return "Not enough trading to score.";
  const upper = rank <= total / 2;
  const z = k => _z(d, k);
  const cat = _describeCatalyst(d.catalyst);
  const plus = cat && !_hasFilingRedFlag(d.catalyst) && (d.catalyst.score ?? 0) > 0 ? `, plus a ${cat}` : "";
  const parts = [];
  if (upper) {
    if (z("near52w") > NEAR_HIGH_Z) parts.push("near its yearly high");
    if (z("lowVol") > STEADY_Z) parts.push("small daily moves");
    if (sectorRank != null && sectorRank <= 3) parts.push(sectorRank === 1 ? "in the strongest sector" : "in a strong sector");
  } else {
    if (z("near52w") < -NEAR_HIGH_Z) parts.push("far below its yearly high");
    if (z("lowVol") < -STEADY_Z) parts.push("large daily moves");
    if (sectorRank != null && sectorRank > sectorCount - 3) parts.push("in a weak sector");
  }
  const base = parts.length ? _capitalise(parts.slice(0, 2).join(", ")) : upper ? "Better than most overall" : "Weaker than most overall";
  return `${base}${plus}.`;
}

function _buildRiskNote(d, peer, marketGate, volAnn) {
  const flags = [];
  if (d.catalyst?.lockinWarning) flags.push("Lock-in expiry supply risk");
  if ((d.catalyst?.types || []).includes("red_flag")) flags.push("Warning flagged in recent filing");
  if ((d.catalyst?.dilutionPressure ?? 0) >= 0.30) flags.push("Right-share dilution overhang");
  if (volAnn != null && volAnn >= 0.42) flags.push(`High volatility (${Math.round(volAnn * 100)}%/yr)`);
  if (d.fundamentals?.pe != null && d.fundamentals.pe > 45) flags.push(`Rich valuation (P/E ${d.fundamentals.pe.toFixed(1)})`);
  if (marketGate.inCashMode) {
    flags.push(`${_describeCashMode(marketGate)}: treat as watchlist or scale in gradually`);
  } else if (marketGate.trendState === "bear") {
    flags.push(`${_describeCashMode(marketGate)}: keep position size small`);
  } else if (marketGate.regime === "stress" || marketGate.regime === "crisis") {
    flags.push(`Market is in ${marketGate.regime} — keep position size small`);
  }
  if (flags.length === 0 && peer?.own20d != null && peer.own20d > 0.12) {
    flags.push(`Already up ${_fmtPct(peer.own20d)} in 20 days — avoid chasing spikes`);
  }
  return flags.slice(0, 2).join(". ") || "Standard NEPSE liquidity and market risk.";
}

const _picksCache = new WeakMap(); // pipeline result -> picks

// Same as buildStockPicks, computed once per pipeline result.
function getStockPicks(result) {
  let picks = _picksCache.get(result);
  if (!picks) _picksCache.set(result, picks = buildStockPicks(result));
  return picks;
}

function buildStockPicks(result) {
  const { tickers, lastPrices, vols, liquidMask, signalData, trendGateState, lastRegime, combinedScale, nrbMacro, dates } = result;
  const idxByTicker = Object.fromEntries(tickers.map((t, i) => [t, i]));
  const { bench20, rankings: sectorRankings } = buildSectorRankings(result);
  const sectorRankByName = Object.fromEntries(sectorRankings.map(s => [s.sector, s]));
  const peerByTicker = analyzePeerCatchUp(result);
  const topN = result.params?.topN ?? 18;

  const investedPct = Math.round((combinedScale ?? 0) * 100);
  const inCashMode = investedPct === 0;
  const marketGate = {
    investedPct,
    inCashMode,
    regime: lastRegime || "calm",
    trendState: trendGateState?.currentState || "bull",
    trendMA: trendGateState?.maLen ?? 50,
    pctVsMA: trendGateState?.pctVsMA ?? null,
    nrbStance: nrbMacro?.stance || "neutral",
    note: `Model is ${investedPct}% invested (${lastRegime || "calm"} market, NRB policy ${nrbMacro?.stance || "neutral"}).`,
  };

  if (inCashMode) {
    marketGate.note = `${_describeCashMode(marketGate)}. The portfolio brake is in cash, so treat these as a ranked watchlist until it turns back on.`;
  } else if (marketGate.trendState === "bear") {
    marketGate.note = `${_describeCashMode(marketGate)}, so the model keeps only ${investedPct}% in shares (${marketGate.regime} market, NRB policy ${marketGate.nrbStance}).`;
  }

  const makeEntry = (d, rank, setup, why, reasons = []) => {
    const idx = idxByTicker[d.ticker];
    const volAnn = idx != null && Number.isFinite(vols?.[idx]) ? vols[idx] * Math.sqrt(252) : null;
    const peer = peerByTicker[d.ticker] || {};
    const secInfo = sectorRankByName[d.sector] || null;
    return {
      ticker: d.ticker,
      sector: d.sector,
      sectorRank: secInfo?.rank ?? null,
      sectorRet20d: secInfo?.avg20 ?? null,
      rank,
      setup,
      price: idx != null ? lastPrices?.[idx] ?? null : null,
      signal: +d.signal.toFixed(2),
      liveWeight: d.weight ?? 0,
      fullBullWeight: d.fullBullWeight ?? d.weight ?? 0,
      own20d: peer.own20d ?? null,
      own60d: peer.own60d ?? null,
      peerAvg20d: peer.peerAvg20d ?? null,
      catchUpGap: peer.catchUpGap ?? null,
      leadingPeers: peer.leadingPeers || [],
      catalyst: d.catalyst || null,
      fundamentals: d.fundamentals || null,
      why,
      short: _shortReason(setup, d, peer, reasons, secInfo?.rank),
      risk: _buildRiskNote(d, peer, marketGate, volAnn),
    };
  };

  // 1. Top Leaders — highest-conviction Brain 1 + Brain 2 ranked stocks
  const leaders = [];
  signalData.forEach((d, idx) => {
    if (leaders.length >= 10) return;
    const rank = idx + 1;
    if (rank > topN) return;
    const ti = idxByTicker[d.ticker];
    if (liquidMask && ti != null && !liquidMask[ti]) return;
    const peer = peerByTicker[d.ticker] || {};
    const sec = sectorRankByName[d.sector];
    const parts = [];
    if (sec) {
      parts.push(`${d.sector} ranks #${sec.rank} over 20d (${_fmtPct(sec.avg20)} vs NEPSE ${_fmtPct(bench20)})`);
    }
    const drivers = [];
    if (_z(d, "near52w") > NEAR_HIGH_Z) drivers.push("trading near its 52-week high");
    if (_z(d, "lowVol") > STEADY_Z) drivers.push("steady low volatility");
    if (drivers.length) parts.push(`Strong trend backed by ${drivers.join(" and ")}`);
    const catDesc = _describeCatalyst(d.catalyst);
    if (catDesc && (d.catalyst?.score ?? 0) > 0) parts.push(`supported by a recent ${catDesc}`);
    if (peer.leadingPeers?.length && (peer.catchUpGap ?? 0) >= 0.015 && (peer.peerAvg20d ?? 0) > 0) {
      const lp = peer.leadingPeers[0];
      parts.push(`correlated peer ${lp.ticker} (${_fmtPct(lp.ret20d)}) is also pulling ahead`);
    }
    const why = parts.length ? `${parts.join("; ")}.` : `Ranked #${rank} overall on trend strength and steady volatility.`;
    leaders.push(makeEntry(d, rank, "Top Leader", why));
  });

  // 2. Peer Catch-Up — favored sector + correlated competitors pulling ahead + strict anti-falling-knife gate
  const catchUpCandidates = [];
  signalData.forEach((d, idx) => {
    const rank = idx + 1;
    const ti = idxByTicker[d.ticker];
    if (liquidMask && ti != null && !liquidMask[ti]) return;
    if (_hasFilingRedFlag(d.catalyst)) return;
    const peer = peerByTicker[d.ticker];
    if (!peer || peer.peerAvg20d == null || peer.own20d == null || peer.catchUpGap == null) return;
    const sec = sectorRankByName[d.sector];
    const sectorFavored = sec && (sec.avg20 > 0 || (sec.vsBench20 != null && sec.vsBench20 > 0.005));
    const peersPullingAhead = peer.peerAvg20d > 0 && peer.catchUpGap >= 0.01 && peer.leadingPeers.length >= 1;
    // Anti-falling-knife & quality gate: reject stocks in freefall or poor trend/vol
    const healthyStock = peer.own20d > -0.08 && (_z(d, "lowVol") > 0 || _z(d, "near52w") > 0) && (d.overlays?.qualityMult ?? 1) >= 0.7;
    if (!sectorFavored || !peersPullingAhead || !healthyStock) return;

    const score =
      peer.peerAvg20d * 20 +
      Math.min(0.12, peer.catchUpGap) * 18 +
      _z(d, "lowVol") * 0.375 +
      _z(d, "near52w") * 0.55 +
      (d.catalyst?.score ?? 0) * 0.8;

    const peerText = peer.leadingPeers
      .slice(0, 2)
      .map(p => `${p.ticker} (${_fmtPct(p.ret20d)})`)
      .join(" and ");
    const catDesc = _describeCatalyst(d.catalyst);
    const catClause = (catDesc && (d.catalyst?.score ?? 0) > 0) ? `, plus a fresh ${catDesc}` : "";
    const why =
      `${d.sector} ranks #${sec.rank} (${_fmtPct(sec.avg20)} vs NEPSE ${_fmtPct(bench20)}). ` +
      `Correlated competitors ${peerText} have pulled ahead while ${d.ticker} (${_fmtPct(peer.own20d)}) ` +
      `trails peers by ${_fmtPct(peer.catchUpGap)} with steady price action${catClause}.`;

    catchUpCandidates.push({ score, entry: makeEntry(d, rank, "Peer Catch-Up", why) });
  });
  catchUpCandidates.sort((a, b) => b.score - a.score);
  const catchUp = catchUpCandidates.slice(0, 8).map(c => c.entry);

  // 3. Catalysts — healthy liquid stocks with positive corporate filings
  const catalystCandidates = [];
  signalData.forEach((d, idx) => {
    const rank = idx + 1;
    const ti = idxByTicker[d.ticker];
    if (liquidMask && ti != null && !liquidMask[ti]) return;
    if (!d.catalyst || (d.catalyst.score ?? 0) < 0.15 || _hasFilingRedFlag(d.catalyst)) return;
    const catDesc = _describeCatalyst(d.catalyst) || "positive corporate filing";
    const why = `${d.ticker} has a recent ${catDesc} (filing score +${d.catalyst.score.toFixed(2)}) and ranks #${rank} overall in ${d.sector}.`;
    catalystCandidates.push({ score: d.catalyst.score * 2 + d.signal * 0.5, entry: makeEntry(d, rank, "Catalyst", why) });
  });
  catalystCandidates.sort((a, b) => b.score - a.score);
  const catalysts = catalystCandidates.slice(0, 8).map(c => c.entry);

  // 4. Cautions — falling knives, red flags, lock-in expiry, heavy right-share dilution
  const cautionCandidates = [];
  signalData.forEach((d, idx) => {
    const rank = idx + 1;
    const peer = peerByTicker[d.ticker] || {};
    const reasons = [];
    if ((d.catalyst?.types || []).includes("red_flag")) reasons.push("regulatory or financial red flag in filings");
    if (d.catalyst?.lockinWarning) reasons.push("lock-in expiry creating share supply overhang");
    if ((d.catalyst?.dilutionPressure ?? 0) >= 0.35) reasons.push(`right-share dilution (${Math.round((d.catalyst.rightShareRatio || 0) * 100)}%)`);
    if (peer.own20d != null && peer.own20d <= -0.10 && _z(d, "lowVol") < -0.8) {
      reasons.push(`sharp 20-day drop (${_fmtPct(peer.own20d)}) with high volatility`);
    }
    if (reasons.length === 0) return;
    const sev = ((d.catalyst?.types || []).includes("red_flag") ? 3 : 0) + (d.catalyst?.lockinWarning ? 2 : 0) + (d.catalyst?.dilutionPressure ?? 0) * 2 + (peer.own20d != null && peer.own20d < -0.10 ? 1 : 0);
    cautionCandidates.push({
      sev,
      entry: makeEntry(d, rank, "Caution", `Flagged for ${reasons.join(" and ")}.`, reasons),
    });
  });
  cautionCandidates.sort((a, b) => b.sev - a.sev);
  const cautions = cautionCandidates.slice(0, 6).map(c => c.entry);

  const standings = Object.fromEntries(signalData.map((d, i) => (
    [d.ticker, _standing(d, i + 1, signalData.length, sectorRankByName[d.sector]?.rank ?? null, sectorRankings.length)]
  )));

  return {
    asOfDate: dates?.[dates.length - 1] ?? null,
    bench20: bench20 != null ? +bench20.toFixed(4) : null,
    marketGate,
    sectorRankings,
    leaders,
    catchUp,
    catalysts,
    cautions,
    peerByTicker,
    standings,
  };
}

export { buildSectorRankings, analyzePeerCatchUp, buildStockPicks, getStockPicks };
