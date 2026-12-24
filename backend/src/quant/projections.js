// Monte-Carlo 5-year portfolio value projections (geometric Brownian
// motion fit to trimmed historical daily returns) — used by the Optimal
// Holdings / Cash Allocator / Portfolio tabs. Moved verbatim from
// src/App.jsx.
import { mkRng } from "./random.js";

function build5YearProjection(returns, weights, initialValue, label = "Strategy", nSim = 400, seed = 99) {
  const rng = mkRng(seed);
  const nD = returns[0]?.length ?? 0;
  if (nD < 20 || !Number.isFinite(initialValue) || initialValue <= 0) return [];

  // Compute historical daily portfolio log-returns accurately:
  //   r_p(t) = ln( cashW + sum_i w_i * exp(r_i(t)) )
  // Using active weights on each day avoids Jensen-inequality drag from
  // summing individual log-returns and skips pre-listing NaN entries.
  const histRets = [];
  for (let t = 0; t < nD; t++) {
    let grossMult = 0;
    let activeW = 0;
    for (let i = 0; i < returns.length; i++) {
      const wi = weights[i] ?? 0;
      if (wi <= 0) continue;
      const ri = returns[i][t];
      if (!Number.isFinite(ri)) continue;
      grossMult += wi * Math.exp(ri);
      activeW += wi;
    }
    if (activeW <= 0) continue;
    const totalW = weights.reduce((a, b) => a + (b > 0 ? b : 0), 0);
    const cashW = Math.max(0, 1 - totalW);
    // Scale active slice to represent totalW when some constituents weren't yet listed
    const investedMult = (grossMult / activeW) * totalW;
    const portMult = cashW + investedMult;
    if (portMult > 0 && Number.isFinite(portMult)) {
      histRets.push(Math.log(portMult));
    }
  }
  if (histRets.length < 20) return [];

  // Use trimmed mean/sd: ignore top+bottom 1% to avoid outlier distortion
  const sorted = [...histRets].sort((a, b) => a - b);
  const trim = Math.floor(sorted.length * 0.01);
  const trimmed = sorted.slice(trim, sorted.length - trim);
  const mu = trimmed.reduce((a, b) => a + b, 0) / trimmed.length;
  const variance = trimmed.reduce((a, b) => a + (b - mu) ** 2, 0) / trimmed.length;
  const sd = Math.sqrt(variance) || 0.008;

  // `histRets` are ALREADY log-returns, so `mu` is already E[Δln V] = μ_arith - 0.5*σ².
  // Subtracting 0.5*variance again would double-apply the Itô correction.
  const drift = mu;

  const years = 5, days = years * 252;

  // Box-Muller transform for standard normal samples
  const randn = () => {
    const u1 = Math.max(1e-10, rng());
    const u2 = rng();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };

  // Run simulations using geometric Brownian motion in log-space
  const sims = Array.from({ length: nSim }, () => {
    let logV = 0;
    return Array.from({ length: days }, () => {
      logV += drift + sd * randn();
      return Math.exp(logV);
    });
  });

  // Build percentile bands at monthly intervals (21 trading days; 12 months = 252 days)
  const step = 21;
  const points = [];
  for (let d = 0; d <= days; d += step) {
    if (d === 0) {
      points.push({ month: 0, label: "Now", p10: initialValue, p25: initialValue, p50: initialValue, p75: initialValue, p90: initialValue });
      continue;
    }
    const vals = sims.map(s => (s[d - 1] ?? s[s.length - 1]) * initialValue).sort((a, b) => a - b);
    const pct = (p) => vals[Math.min(Math.floor(vals.length * p), vals.length - 1)];
    const month = Math.round(d / 21);
    points.push({
      month,
      label: month % 12 === 0 ? `Y${month / 12}` : "",
      p10: Math.round(pct(0.10)),
      p25: Math.round(pct(0.25)),
      p50: Math.round(pct(0.50)),
      p75: Math.round(pct(0.75)),
      p90: Math.round(pct(0.90)),
    });
  }
  return points;
}

// Build projection from actual value-weighted portfolio holdings (or equal-weight fallback)
function buildEqualWeightProjection(returns, tickers, portfolioSymbols, initialValue, symbolValues = null) {
  if (!portfolioSymbols || portfolioSymbols.length === 0) {
    const w = new Array(tickers.length).fill(1 / (tickers.length || 1));
    return build5YearProjection(returns, w, initialValue, "Hold", 400, 77);
  }
  const w = new Array(tickers.length).fill(0);
  if (symbolValues && typeof symbolValues === "object") {
    let totalVal = 0;
    portfolioSymbols.forEach(sym => {
      const idx = tickers.indexOf(sym);
      const val = symbolValues[sym];
      if (idx !== -1 && Number.isFinite(val) && val > 0) {
        w[idx] += val;
        totalVal += val;
      }
    });
    if (totalVal > 0) {
      for (let i = 0; i < w.length; i++) w[i] /= totalVal;
      return build5YearProjection(returns, w, initialValue, "Hold", 400, 77);
    }
  }
  let count = 0;
  portfolioSymbols.forEach(sym => {
    const idx = tickers.indexOf(sym);
    if (idx !== -1 && w[idx] === 0) { w[idx] = 1; count++; }
  });
  if (count > 0) w.forEach((_, i) => { if (w[i] > 0) w[i] = 1 / count; });
  return build5YearProjection(returns, w, initialValue, "Hold", 400, 77);
}

export { build5YearProjection, buildEqualWeightProjection };
