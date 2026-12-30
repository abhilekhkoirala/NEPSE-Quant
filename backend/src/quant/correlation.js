// Correlation-matrix utilities: EWMA correlation estimation, flat n×n
// indexing helpers, and the graph-Laplacian diffusion used by the ensemble
// signal / regime engine. Moved verbatim from src/App.jsx.
// (EWMA_LAMBDA itself lives in config/constants.js — callers pass it in.)

function corrGet(C, n, i, j) { return C[i * n + j]; }


// Correlation of two return rows using only the days both have, for pairs where
// one was not listed for the whole window. Means and variances come from the same
// days as the covariance, otherwise the result can fall outside [-1, 1].
function _overlapCorr(ri, rj, w, T) {
  let n = 0, sw = 0, si = 0, sj = 0;
  for (let t = 0; t < T; t++) {
    if (!Number.isFinite(ri[t]) || !Number.isFinite(rj[t])) continue;
    n++; sw += w[t]; si += w[t] * ri[t]; sj += w[t] * rj[t];
  }
  if (n < Math.min(10, T) || sw <= 0) return 0; // too few shared days to say anything
  const mi = si / sw, mj = sj / sw;
  let cij = 0, cii = 0, cjj = 0;
  for (let t = 0; t < T; t++) {
    if (!Number.isFinite(ri[t]) || !Number.isFinite(rj[t])) continue;
    const a = ri[t] - mi, b = rj[t] - mj;
    cij += w[t] * a * b; cii += w[t] * a * a; cjj += w[t] * b * b;
  }
  const denom = Math.sqrt(cii * cjj);
  return denom > 1e-18 ? Math.max(-1, Math.min(1, cij / denom)) : 0;
}

function corrMatEWMA(rets, s, e, lambda=0.94, dates=null) {
  const n = rets.length;
  const T = Math.max(0, e - s);
  const C = new Float64Array(n * n);
  if (n === 0 || T === 0) {
    for (let i = 0; i < n; i++) C[i * n + i] = 1;
    return C;
  }

  const r = rets.map(row => row.slice(s, e));
  // Circuit breaker (M2): identify days where >15% of active tickers hit the NEPSE daily limit
  // (±10% -> ~0.095 before 2026-04-20; ±15% -> ~0.135 from 2026-04-20 onward)
  const cbWeight = Array.from({ length: T }, (_, t) => {
    const dt = dates?.[s + t + 1] || "";
    const cbThresh = dt >= "2026-04-20" ? 0.135 : 0.095;
    let active = 0, hits = 0;
    for (let i = 0; i < n; i++) {
      const v = r[i][t];
      if (Number.isFinite(v)) {
        active++;
        if (Math.abs(v) >= cbThresh) hits++;
      }
    }
    const hitFrac = active > 0 ? hits / active : 0;
    return hitFrac > 0.15 ? 0.3 : 1.0;
  });

  const w = Array.from({ length: T }, (_, t) => Math.pow(lambda, T - 1 - t) * cbWeight[t]);

  // Per-ticker EWMA mean/std computed only over finite (listed) observations
  const mu = new Float64Array(n);
  const vari = new Float64Array(n);
  const activeCount = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    let wsum = 0, msum = 0, cnt = 0;
    const row = r[i];
    for (let t = 0; t < T; t++) {
      const x = row[t];
      if (!Number.isFinite(x)) continue;
      wsum += w[t];
      msum += w[t] * x;
      cnt++;
    }
    activeCount[i] = cnt;
    if (wsum > 0 && cnt >= 2) {
      const mean = msum / wsum;
      mu[i] = mean;
      let vsum = 0;
      for (let t = 0; t < T; t++) {
        const x = row[t];
        if (!Number.isFinite(x)) continue;
        const d = x - mean;
        vsum += w[t] * d * d;
      }
      vari[i] = Math.sqrt(vsum / wsum) || 1e-9;
    } else {
      mu[i] = 0;
      vari[i] = 1e-9;
    }
  }

  // Symmetric pairwise EWMA correlation over overlapping finite observations
  for (let i = 0; i < n; i++) {
    C[i * n + i] = 1;
    for (let j = i + 1; j < n; j++) {
      if (activeCount[i] < 2 || activeCount[j] < 2) {
        C[i * n + j] = 0;
        C[j * n + i] = 0;
        continue;
      }
      const ri = r[i], rj = r[j];
      if (activeCount[i] < T || activeCount[j] < T) {
        const val = _overlapCorr(ri, rj, w, T);
        C[i * n + j] = val;
        C[j * n + i] = val;
        continue;
      }
      let wsum = 0, cov = 0, overlap = 0;
      const mi = mu[i], mj = mu[j];
      for (let t = 0; t < T; t++) {
        const xi = ri[t], xj = rj[t];
        if (!Number.isFinite(xi) || !Number.isFinite(xj)) continue;
        wsum += w[t];
        cov += w[t] * (xi - mi) * (xj - mj);
        overlap++;
      }
      const val = (wsum > 0 && overlap >= 2)
        ? Math.max(-1, Math.min(1, (cov / wsum) / (vari[i] * vari[j])))
        : 0;
      C[i * n + j] = val;
      C[j * n + i] = val;
    }
  }
  return C;
}

// Helper: convert flat Float64Array back to nested array format
function corrMatFromFlat(C, n) {
  return Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => C[i * n + j]));
}

// Build a sparse normalized random-walk graph Laplacian representation:
//   L_rw = I - D^-1 W
// Normalizing by row degree guarantees eigenvalues lie in [0, 2] regardless of
// universe size N or average correlation level, preventing the exponential
// numerical explosion that occurred with unnormalized L = D - W on 150-300+ stocks.
function buildL(corr) {
  const n = corr.length;
  const edges = []; // packed [i, j, w] — off-diagonal positive weights only
  const degree = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i !== j) {
        const w = Math.max(0, corr[i][j]);
        if (w > 0) {
          edges.push(i, j, w);
          degree[i] += w;
        }
      }
    }
  }
  return { edges, degree, n };
}

// Sparse normalized diffusion:
//   (L_rw * v)[i] = v[i] - (1 / degree[i]) * sum_j(W[i][j] * v[j])   if degree[i] > 0 else 0
// Explicit Euler step v <- v - alpha * L_rw * v is guaranteed stable for 0 < alpha <= 0.5
// (clamped defensively to [0, 0.5] so bad caller params can never diverge).
function diffuse(x, L, alpha = 0.15, steps = 8) {
  const { edges, degree, n } = L;
  const safeAlpha = Math.max(0, Math.min(0.5, Number.isFinite(alpha) ? alpha : 0.15));
  const safeSteps = Math.max(0, Math.min(200, Math.floor(Number.isFinite(steps) ? steps : 8)));
  const v = new Float64Array(n);
  for (let i = 0; i < n; i++) v[i] = Number.isFinite(x[i]) ? x[i] : 0;
  const neighborAvg = new Float64Array(n);

  for (let s = 0; s < safeSteps; s++) {
    neighborAvg.fill(0);
    for (let k = 0; k < edges.length; k += 3) {
      const i = edges[k], j = edges[k + 1], w = edges[k + 2];
      neighborAvg[i] += w * v[j];
    }
    for (let i = 0; i < n; i++) {
      if (degree[i] > 1e-12) {
        const lv = v[i] - neighborAvg[i] / degree[i];
        v[i] -= safeAlpha * lv;
      }
    }
  }
  return Array.from(v);
}


export { corrGet, corrMatEWMA, corrMatFromFlat, buildL, diffuse };
