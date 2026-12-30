// Jointly enforce individual position cap (safeMaxPos) and sector cap (sectorCap)
// while redistributing excess ONLY into positions/sectors that still have headroom.
// Never blindly re-normalize after capping (which would break both caps).
function enforceJointCaps(rawW, sectors, nSectors, safeMaxPos, sectorCap) {
  const nS = rawW.length;
  const gross1 = rawW.reduce((a, b) => a + Math.abs(b), 0);
  if (gross1 <= 1e-12) return new Array(nS).fill(0);
  let w = rawW.map(x => Math.max(0, x) / gross1);

  const secIndices = Array.from({ length: nSectors }, (_, sec) =>
    w.map((_, i) => i).filter(i => sectors[i] === sec)
  );

  for (let iter = 0; iter < 30; iter++) {
    for (let i = 0; i < nS; i++) {
      if (w[i] > safeMaxPos + 1e-9) w[i] = safeMaxPos;
    }

    for (let sec = 0; sec < nSectors; sec++) {
      const idxs = secIndices[sec];
      if (idxs.length === 0) continue;
      const secSum = idxs.reduce((a, i) => a + w[i], 0);
      if (secSum > sectorCap + 1e-9) {
        const s = sectorCap / secSum;
        for (const i of idxs) w[i] *= s;
      }
    }

    const total = w.reduce((a, b) => a + b, 0);
    const deficit = 1 - total;
    if (deficit <= 1e-7) break;

    const secSums = secIndices.map(idxs => idxs.reduce((a, i) => a + w[i], 0));
    let pool = 0;
    const eligible = [];
    for (let i = 0; i < nS; i++) {
      if (w[i] > 0 && w[i] < safeMaxPos - 1e-9 && secSums[sectors[i]] < sectorCap - 1e-9) {
        eligible.push(i);
        pool += w[i];
      }
    }
    if (pool <= 1e-9) break;
    const factor = (pool + deficit) / pool;
    for (const i of eligible) {
      w[i] = Math.min(safeMaxPos, w[i] * factor);
    }
  }

  for (let i = 0; i < nS; i++) if (w[i] > safeMaxPos) w[i] = safeMaxPos;
  for (let sec = 0; sec < nSectors; sec++) {
    const idxs = secIndices[sec];
    const secSum = idxs.reduce((a, i) => a + w[i], 0);
    if (secSum > sectorCap) {
      const s = sectorCap / secSum;
      for (const i of idxs) w[i] *= s;
    }
  }
  const finalSum = w.reduce((a, b) => a + b, 0);
  if (finalSum > 1 + 1e-9) {
    w = w.map(x => x / finalSum);
  }
  return w;
}

// Legacy sector-stratified allocator (kept exported for backwards compatibility).
function buildWeights(sig, sectors, volScales, nSectors, betas = null, regime = "calm", maxPos = 0.22, activeMask = null) {
  const nS = sig.length;
  const rawW = new Array(nS).fill(0);
  const volFloor = 0.005;
  const safeMaxPos = Math.max(0.01, Math.min(1, Number.isFinite(maxPos) ? maxPos : 0.22));
  const SECTOR_CAP = 0.44;

  for (let sec = 0; sec < nSectors; sec++) {
    const idx = [];
    for (let i = 0; i < nS; i++) {
      if (sectors[i] === sec && (!activeMask || activeMask[i]) && Number.isFinite(sig[i])) {
        idx.push(i);
      }
    }
    if (idx.length < 2) continue;
    const ranked = idx.map(i => ({ i, s: sig[i] })).sort((a, b) => b.s - a.s);
    const topHalf = ranked.slice(0, Math.ceil(ranked.length / 2));
    const nTop = topHalf.length;
    const denom = (nTop * (nTop + 1)) / 2;
    topHalf.forEach(({ i }, rank) => {
      const rankW = (nTop - rank) / denom;
      const isRisky = (regime === "stress" || regime === "crisis");
      const betaVal = (betas && Number.isFinite(betas[i])) ? betas[i] : 1;
      const betaAdj = (betas && isRisky) ? Math.max(0.6, betaVal > 1.2 ? betaVal * 1.5 : betaVal) : 1;
      const v = Math.max(volFloor, volScales[i] || 0);
      const volPenalty = isRisky ? v : Math.sqrt(v);
      rawW[i] = rankW / (volPenalty * betaAdj);
    });
  }

  return enforceJointCaps(rawW, sectors, nSectors, safeMaxPos, SECTOR_CAP);
}

const VOL_FLOOR = 0.006;

// How much pairwise correlations are shrunk toward zero. Less in risky markets,
// when stocks really do fall together.
function ercShrinkage(regime) {
  return regime === "stress" || regime === "crisis" ? 0.15 : 0.25;
}

// M x M covariance of the selected stocks, off-diagonals shrunk toward zero:
// (1 - shrinkage) * Sigma + shrinkage * diag(Sigma). Used both to size positions
// and to report their risk shares, so the two always agree.
function buildShrunkCov(selectedIndices, corrFlat, nS, volScales, shrinkage, volFloor = VOL_FLOOR) {
  const M = selectedIndices.length;
  const sig = selectedIndices.map(i => Math.max(volFloor, volScales[i] || 0.02));
  const cov = new Float64Array(M * M);
  for (let a = 0; a < M; a++) {
    cov[a * M + a] = sig[a] * sig[a];
    for (let b = a + 1; b < M; b++) {
      const rawRho = corrFlat[selectedIndices[a] * nS + selectedIndices[b]];
      const rho = Number.isFinite(rawRho) ? Math.max(-0.95, Math.min(0.95, rawRho)) : 0;
      const c = (1 - shrinkage) * rho * sig[a] * sig[b];
      cov[a * M + b] = c;
      cov[b * M + a] = c;
    }
  }
  return cov;
}

// Conviction-budgeted Equal Risk Contribution (risk parity) weights: stock a
// contributes the share budgets[a] of portfolio variance, so a cluster of
// correlated stocks cannot dominate. Solved by cyclical coordinate descent
// (Griveau-Billion, Richard & Roncalli 2013), which converges for any positive
// definite covariance, including strongly negative correlations.
function computeERCWeights(selectedIndices, corrFlat, nS, volScales, budgets, volFloor = VOL_FLOOR, shrinkage = 0.25) {
  const M = selectedIndices.length;
  if (M === 0) return [];
  if (M === 1) return [1.0];

  const cov = buildShrunkCov(selectedIndices, corrFlat, nS, volScales, shrinkage, volFloor);
  const bSum = budgets.reduce((acc, x) => acc + Math.max(1e-6, x), 0) || 1;
  const bNorm = budgets.map(x => Math.max(1e-6, x) / bSum);

  // Minimise 0.5 x'Cx - sum(b * ln x): each coordinate has a closed-form positive root.
  const x = bNorm.map((b, a) => Math.sqrt(b) / Math.sqrt(cov[a * M + a]));
  for (let iter = 0; iter < 200; iter++) {
    let maxRel = 0;
    for (let a = 0; a < M; a++) {
      const off = a * M;
      let c = 0;
      for (let b = 0; b < M; b++) if (b !== a) c += cov[off + b] * x[b];
      const v = cov[off + a];
      const next = (-c + Math.sqrt(c * c + 4 * v * bNorm[a])) / (2 * v);
      maxRel = Math.max(maxRel, Math.abs(next - x[a]) / x[a]);
      x[a] = next;
    }
    if (maxRel < 1e-8) break;
  }
  const sum = x.reduce((acc, v) => acc + v, 0);
  if (!Number.isFinite(sum) || sum <= 0) return bNorm; // only if the inputs were not finite
  return x.map(v => v / sum);
}

// Concentrated Global Top-N allocator with Rank-Buffer Hysteresis & optional ERC covariance risk parity.
// - Ranks all active, liquid equities globally by blended multi-factor score.
// - Retains existing holdings (`prevW[i] > 1e-4`) as long as their global rank stays
//   within `holdBuffer * topN` (default 2x) to slash round-trip NEPSE transaction fees.
// - When `corrFlat` (nS x nS EWMA correlation matrix) is supplied, computes Ledoit-Wolf
//   shrunk Equal Risk Contribution (ERC) weights tilted by rank conviction & beta.
// - Enforces strict per-stock `maxPos` (default 15%) and `sectorCap` (default 35%).
function buildTopNWeights(sig, sectors, volScales, nSectors, opts = {}) {
  const {
    topN = 18,
    holdBuffer = 2.0,
    prevW = null,
    maxPos = 0.15,
    sectorCap = 0.35,
    betas = null,
    regime = "calm",
    activeMask = null,
    corrFlat = null,
  } = opts;

  const nS = sig.length;
  const volFloor = VOL_FLOOR;
  const safeMaxPos = Math.max(0.02, Math.min(1, Number.isFinite(maxPos) ? maxPos : 0.15));
  const safeSectorCap = Math.max(safeMaxPos, Math.min(1, Number.isFinite(sectorCap) ? sectorCap : 0.35));

  const ranked = [];
  for (let i = 0; i < nS; i++) {
    if ((!activeMask || activeMask[i]) && Number.isFinite(sig[i])) {
      ranked.push({ i, s: sig[i] });
    }
  }
  if (ranked.length === 0) return new Array(nS).fill(0);
  ranked.sort((a, b) => b.s - a.s);

  const N = Math.max(1, Math.min(Math.round(topN), ranked.length));
  const bufferRank = Math.min(ranked.length, Math.max(N, Math.round(N * Math.max(1, holdBuffer))));

  // 1. Retain incumbent holdings still inside the rank buffer (sorted best-rank first)
  const selected = [];
  const chosenSet = new Set();
  if (prevW && prevW.length === nS) {
    for (let r = 0; r < bufferRank && selected.length < N; r++) {
      const idx = ranked[r].i;
      if (prevW[idx] > 1e-4) {
        selected.push({ i: idx, rank: r });
        chosenSet.add(idx);
      }
    }
  }

  // 2. Fill remaining slots from the top-ranked non-held equities, respecting sector diversity
  //    so we don't pack all slots into a single sector and leave unallocated cash.
  const maxPerSectorCount = Math.max(2, Math.ceil((safeSectorCap / safeMaxPos) + 1));
  const secCounts = new Array(nSectors).fill(0);
  for (const item of selected) {
    const sec = sectors[item.i];
    if (sec >= 0 && sec < nSectors) secCounts[sec]++;
  }

  // First pass: prefer candidates from sectors with headroom
  for (let r = 0; r < ranked.length && selected.length < N; r++) {
    const idx = ranked[r].i;
    if (chosenSet.has(idx)) continue;
    const sec = sectors[idx];
    if (sec >= 0 && sec < nSectors && secCounts[sec] >= maxPerSectorCount) continue;
    selected.push({ i: idx, rank: r });
    chosenSet.add(idx);
    if (sec >= 0 && sec < nSectors) secCounts[sec]++;
  }
  // Fallback pass if universe has few sectors
  for (let r = 0; r < ranked.length && selected.length < N; r++) {
    const idx = ranked[r].i;
    if (chosenSet.has(idx)) continue;
    selected.push({ i: idx, rank: r });
    chosenSet.add(idx);
  }

  // Sort selected by global rank for conviction tilt
  selected.sort((a, b) => a.rank - b.rank);
  const isRisky = (regime === "stress" || regime === "crisis");
  const rawW = new Array(nS).fill(0);
  const M = selected.length;

  const hasValidCorr = corrFlat && corrFlat.length === nS * nS;
  if (hasValidCorr && M >= 2) {
    const selIdx = selected.map(s => s.i);
    const budgets = selected.map(({ i }, pos) => {
      const conv = 0.70 + 0.60 * ((M - pos) / M);
      const betaVal = (betas && Number.isFinite(betas[i])) ? betas[i] : 1.0;
      const betaAdj = (betas && isRisky) ? Math.max(0.6, betaVal > 1.2 ? betaVal * 1.4 : betaVal) : 1.0;
      return conv / betaAdj;
    });
    const ercW = computeERCWeights(selIdx, corrFlat, nS, volScales, budgets, volFloor, ercShrinkage(regime));
    for (let k = 0; k < M; k++) rawW[selIdx[k]] = ercW[k];
  } else {
    selected.forEach(({ i }, pos) => {
      // Moderate rank conviction (top rank ~1.3x vs bottom selected ~0.7x)
      const conv = 0.70 + 0.60 * ((M - pos) / M);
      const v = Math.max(volFloor, volScales[i] || 0.02);
      const betaVal = (betas && Number.isFinite(betas[i])) ? betas[i] : 1.0;
      const betaAdj = (betas && isRisky) ? Math.max(0.6, betaVal > 1.2 ? betaVal * 1.4 : betaVal) : 1.0;
      const volPenalty = isRisky ? v : Math.pow(v, 0.75);
      rawW[i] = conv / (volPenalty * betaAdj);
    });
  }

  return enforceJointCaps(rawW, sectors, nSectors, safeMaxPos, safeSectorCap);
}

export { buildWeights, buildTopNWeights, computeERCWeights, buildShrunkCov, ercShrinkage };
