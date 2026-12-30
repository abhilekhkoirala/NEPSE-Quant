// Price/sector CSV parsing and the synthetic-data fallback generator used
// when no real data source (server scrape or static snapshot) is
// reachable. Moved verbatim from src/App.jsx.
import { mkRng } from "../quant/random.js";
import { FALLBACK_SEC_NAMES } from "../config/constants.js";

function generateData(nD = 750) {
  const rng = mkRng(42);
  const tickers = ["NICA","NMB","ADBL","GBIME","PRVU","JBBL","NIMB","CZBIL","NICLBSL","UPPER","SHPC","KPCL","SRLI","RNLI","NIFRA"];
  const sectors = [0,0,0,0,0,0,1,1,1,2,2,2,3,3,4];
  const mBeta = tickers.map(() => 0.5 + rng() * 0.9);
  const sBeta = tickers.map(() => 0.2 + rng() * 0.6);
  const alpha = tickers.map(() => (rng() - 0.5) * 0.00055);
  const mRet = Array.from({ length: nD }, (_, t) => {
    const crisis = t > 260 && t < 420, recovery = t > 420 && t < 520;
    const sigma = crisis ? 0.024 : recovery ? 0.016 : 0.013;
    const drift = crisis ? -0.0022 : recovery ? 0.0010 : 0.0003;
    return (rng() - 0.5) * sigma + drift;
  });
  const sRet = Array.from({ length: 5 }, () =>
    Array.from({ length: nD }, (_, t) => (rng() - 0.5) * (t > 260 && t < 420 ? 0.014 : 0.008)));
  const idio = tickers.map((_, i) => {
    const a = new Array(nD); a[0] = (rng() - 0.5) * 0.011;
    for (let t = 1; t < nD; t++) a[t] = 0.13 * a[t-1] + (rng()-0.5)*0.01 + alpha[i];
    return a;
  });
  const returns = tickers.map((_, i) =>
    Array.from({ length: nD }, (_, t) => mBeta[i]*mRet[t] + sBeta[i]*sRet[sectors[i]][t] + idio[i][t]));
  // Synthetic calendar so this fallback dataset carries the same `dates`
  // shape (nD+1 entries, one per "price row") that parseCSVData produces
  // from a real CSV — keeps downstream code (periods date-labeling) from
  // needing to special-case the no-dates case.
  const dayMs = 86400000;
  const base = Date.UTC(2020, 0, 1);
  const dates = Array.from({ length: nD + 1 }, (_, i) => new Date(base + i * dayMs).toISOString().slice(0, 10));
  const lastPrices = returns.map(row => {
    let p = 350;
    for (let t = 0; t < row.length; t++) p *= Math.exp(row[t]);
    return +p.toFixed(2);
  });
  return { tickers, sectors, sectorNames: FALLBACK_SEC_NAMES, returns, nD, lastPrices, dates };
}


function parseSectorCSV(csvText) {
  const lines = csvText.trim().split("\n").map(l => l.trim()).filter(Boolean);
  // Use a Set for O(1) membership checks while preserving insertion order
  const sectorSetObj = new Set();
  const tickerToSectorName = {};
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(",").map(c => c.replace(/^"|"$/g, "").trim());
    if (cols.length < 3) continue;
    const [symbol, , sector] = cols;
    if (!symbol || !sector) continue;
    tickerToSectorName[symbol] = sector;
    sectorSetObj.add(sector);
  }
  const sectorNames = [...sectorSetObj];
  // Build a Map for O(1) index lookups instead of repeated indexOf calls
  const sectorIdx = new Map(sectorNames.map((s, i) => [s, i]));
  const tickerToIdx = Object.fromEntries(
    Object.entries(tickerToSectorName).map(([sym, sec]) => [sym, sectorIdx.get(sec) ?? 0])
  );
  return { sectorNames, tickerToIdx };
}


function parseCSVData(csvText, sectorMeta = null) {
  const lines = csvText.trim().split("\n").map(l => l.trim()).filter(Boolean);
  if (lines.length < 10) throw new Error("CSV too short.");
  const headers = lines[0].split(",").map(h => h.trim().replace(/^"|"$/g, ""));
  const tickers = headers.slice(1);
  if (tickers.length === 0) throw new Error("No ticker columns found.");

  let sectorNames;
  let tickerToIdx;
  if (sectorMeta && sectorMeta.sectorNames.length > 0) {
    sectorNames = [...sectorMeta.sectorNames];
    tickerToIdx = sectorMeta.tickerToIdx;
    // Tickers absent from the sector file go to "Other", never to a real sector
    if (tickers.some(t => tickerToIdx[t] === undefined) && !sectorNames.includes("Other")) {
      sectorNames.push("Other");
    }
  } else {
    sectorNames = [...FALLBACK_SEC_NAMES];
    const FALLBACK_MAP = {
      NICA:0, NMB:0, ADBL:0, GBIME:0, PRVU:0, JBBL:0, SANIMA:0, EBL:0, HBL:0, KBL:0, MBL:0, NBL:0, NABIL:0, PCBL:0, SBI:0, SBL:0, BOKL:0, CBL:0, NIB:0, SCB:0,
      NIMB:1, CZBIL:1, NICLBSL:1, GUFL:1, MFIL:1, GFCL:1,
      UPPER:2, SHPC:2, KPCL:2, BPCL:2, RIDI:2, API:2, HDHPC:2, RHPC:2, NHPC:2, NGPL:2, SSHL:2, AKPL:2,
      SRLI:3, RNLI:3, NLICL:3, LICN:3, ALICL:3,
    };
    tickerToIdx = {};
    for (const t of tickers) tickerToIdx[t] = FALLBACK_MAP[t] ?? (sectorNames.length - 1);
  }
  const otherIdx = sectorNames.includes("Other") ? sectorNames.indexOf("Other") : sectorNames.length - 1;
  const sectors = tickers.map(t => tickerToIdx[t] ?? otherIdx);

  const prices = tickers.map(() => []);
  const dates = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(",").map(c => c.trim().replace(/^"|"$/g, ""));
    dates.push(cols[0]);
    for (let j = 0; j < tickers.length; j++) {
      const v = parseFloat(cols[j + 1]);
      prices[j].push(isNaN(v) || v <= 0 ? null : v);
    }
  }

  // Forward-fill ONLY after a stock's first valid trade date.
  // Never backfill pre-IPO nulls with a future listing price (lookahead bias).
  prices.forEach(col => {
    let last = null;
    for (let i = 0; i < col.length; i++) {
      if (col[i] !== null) last = col[i];
      else if (last !== null) col[i] = last;
    }
  });

  // Date-based NEPSE daily price limits (M2, N10):
  //   - Before 2026-04-20: ±10% (ln(0.90)≈-0.1054, ln(1.10)≈+0.0953)
  //   - From   2026-04-20: ±15% (ln(0.85)≈-0.1625, ln(1.15)≈+0.1398)
  // Flag moves beyond the single-session circuit for corporate-action review rather than
  // clipping legitimate 15% sessions or multi-day moves across trading halts.
  const nD = prices[0].length - 1;
  const corporateActionFlags = [];
  const returns = prices.map((col, sIdx) =>
    Array.from({ length: nD }, (_, t) => {
      const p0 = col[t], p1 = col[t + 1];
      if (p0 === null || p1 === null || p0 <= 0 || p1 <= 0) return NaN;
      const ret = Math.log(p1 / p0);
      if (!Number.isFinite(ret)) return NaN;
      const dt = dates[t + 1] || "";
      const loLim = dt >= "2026-04-20" ? Math.log(0.85) - 0.005 : Math.log(0.90) - 0.005;
      const hiLim = dt >= "2026-04-20" ? Math.log(1.15) + 0.005 : Math.log(1.10) + 0.005;
      if (ret < loLim || ret > hiLim) {
        corporateActionFlags.push({ ticker: tickers[sIdx], date: dt, logRet: +ret.toFixed(4) });
        // R6: Exclude extreme single-session unadjusted split/bonus halvings (> ±35%)
        // so they cannot enter the backtest as fake -50% losses or trigger stop-losses.
        if (ret < Math.log(0.65) || ret > Math.log(1.35)) {
          return NaN;
        }
      }
      return ret;
    })
  );

  // Last available price per ticker
  const lastPrices = prices.map(col => {
    for (let i = col.length - 1; i >= 0; i--) {
      if (col[i] !== null) return col[i];
    }
    return null;
  });

  // dates[i] is the calendar date of price row i (length nD+1).
  // returns[stock][t] = log(price[t+1]/price[t]) realized on dates[t+1].
  return { tickers, sectors, sectorNames, returns, nD, lastPrices, dates, corporateActionFlags };
}

// Latest index close on or before the last price date (display only).
function lastIndexLevel(csvText, targetDates) {
  return lastIndexPoint(csvText, targetDates).level;
}

function lastIndexPoint(csvText, targetDates) {
  const end = targetDates?.[targetDates.length - 1];
  if (!csvText || !end) return { date: null, level: null };
  let bestDate = "", level = null;
  for (const line of csvText.trim().split(/\r?\n/).slice(1)) {
    const [d, raw] = line.split(",").map(c => c.trim().replace(/^"|"$/g, ""));
    const v = parseFloat(raw);
    if (d && d <= end && d > bestDate && Number.isFinite(v) && v > 0) { bestDate = d; level = v; }
  }
  return { date: bestDate || null, level };
}

function parseIndexCSV(csvText, targetDates) {
  if (!csvText || !targetDates || targetDates.length < 2) return null;
  const lines = csvText.trim().split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length < 10) return null;

  const byDate = new Map();
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(",").map(c => c.trim().replace(/^"|"$/g, ""));
    if (cols.length < 2) continue;
    const v = parseFloat(cols[1]);
    if (cols[0] && Number.isFinite(v) && v > 0) byDate.set(cols[0], v);
  }
  if (byDate.size < 10) return null;

  // Align onto targetDates (length nD + 1), forward-filling only after first valid date
  const aligned = new Array(targetDates.length).fill(null);
  let last = null;
  for (let i = 0; i < targetDates.length; i++) {
    const v = byDate.get(targetDates[i]);
    if (v !== undefined) {
      aligned[i] = v;
      last = v;
    } else if (last !== null) {
      aligned[i] = last;
    }
  }

  const nD = targetDates.length - 1;
  const benchmarkReturns = new Array(nD);
  let validCount = 0;
  for (let t = 0; t < nD; t++) {
    const p0 = aligned[t], p1 = aligned[t + 1];
    if (p0 !== null && p1 !== null && p0 > 0 && p1 > 0) {
      const r = Math.log(p1 / p0);
      const dt = targetDates[t + 1] || "";
      const loLim = dt >= "2026-04-20" ? Math.log(0.85) - 0.005 : Math.log(0.90) - 0.005;
      const hiLim = dt >= "2026-04-20" ? Math.log(1.15) + 0.005 : Math.log(1.10) + 0.005;
      benchmarkReturns[t] = Number.isFinite(r)
        ? Math.max(loLim, Math.min(hiLim, r))
        : 0;
      validCount++;
    } else {
      benchmarkReturns[t] = NaN;
    }
  }
  return validCount >= 10 ? benchmarkReturns : null;
}

function parseTurnoverCSV(csvText, tickers, targetDates) {
  if (!csvText || !tickers?.length || !targetDates || targetDates.length < 2) return null;
  const lines = csvText.trim().split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length < 2) return null;

  const headers = lines[0].split(",").map(h => h.trim().replace(/^"|"$/g, ""));
  const colByTicker = new Map();
  for (let j = 1; j < headers.length; j++) colByTicker.set(headers[j], j);

  const dateToIdx = new Map();
  for (let i = 1; i < targetDates.length; i++) dateToIdx.set(targetDates[i], i - 1);

  const nD = targetDates.length - 1;
  const turnover = tickers.map(() => new Array(nD).fill(0));
  const tickerCols = tickers.map(t => colByTicker.get(t) ?? -1);

  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(",").map(c => c.trim().replace(/^"|"$/g, ""));
    const t = dateToIdx.get(cols[0]);
    if (t === undefined) continue;
    for (let s = 0; s < tickers.length; s++) {
      const cIdx = tickerCols[s];
      if (cIdx < 0) continue;
      const v = parseFloat(cols[cIdx]);
      if (Number.isFinite(v) && v > 0) turnover[s][t] = v;
    }
  }
  return turnover;
}

export { generateData, parseSectorCSV, parseCSVData, parseIndexCSV, lastIndexLevel, lastIndexPoint, parseTurnoverCSV };
