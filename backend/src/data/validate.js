// Sanity checks on the scraped data set, shared by the paper ledger job and
// the remote sync. Pure functions, no file access.

const MIN_UNIVERSE = 150;       // a full scrape returns ~250 tickers
const MAX_UNIVERSE_DROP = 0.20; // vs the previous good file

function isIsoDate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const ms = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === s;
}

// NEPSE never trades on Saturday. Files written before the Dec 2026 scraper fix
// have every session one day late, so Friday sessions show up as Saturdays.
function hasLateDates(dates, lookback = 60) {
  const recent = (dates || []).slice(-lookback);
  const saturdays = recent.filter(d => isIsoDate(d) && new Date(`${d}T00:00:00Z`).getUTCDay() === 6);
  return saturdays.length >= 3;
}

// Reasons the loaded data set must not be used to step the paper ledger.
function findLedgerInputProblems(raw, { heldTickers = [] } = {}) {
  const problems = [];
  const lastDate = raw?.dates?.[raw.dates.length - 1];
  if (!isIsoDate(lastDate)) problems.push("price file has no valid last date");
  if ((raw?.tickers?.length || 0) < MIN_UNIVERSE) {
    problems.push(`only ${raw?.tickers?.length || 0} tickers in the price file (need ${MIN_UNIVERSE})`);
  }
  if (hasLateDates(raw?.dates)) {
    problems.push("price dates are one day late (old scraper output); re-run scrape_nepse.py");
  }
  if (!raw?.benchmarkReturns) {
    problems.push("NEPSE index file is missing");
  } else if (raw.benchmarkLastDate !== lastDate) {
    problems.push(`NEPSE index ends ${raw.benchmarkLastDate} but prices end ${lastDate}`);
  }
  if (heldTickers.length > 0 && raw?.tickers) {
    const have = new Set(raw.tickers);
    const missing = heldTickers.filter(t => !have.has(t));
    if (missing.length / heldTickers.length > MAX_UNIVERSE_DROP) {
      problems.push(`${missing.length} of ${heldTickers.length} held stocks are missing: ${missing.slice(0, 8).join(", ")}`);
    }
  }
  return problems;
}

export { MIN_UNIVERSE, MAX_UNIVERSE_DROP, isIsoDate, hasLateDates, findLedgerInputProblems };
