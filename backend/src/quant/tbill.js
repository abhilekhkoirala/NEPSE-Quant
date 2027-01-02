// What money left in Nepal government 91-day T-bills would have become.
// Used only as a comparison for the live record: the model itself earns 0% on cash.
//
// The daily data run adds new auctions to tbill_rates.json (scrape_tbills.py). The
// rows below are the starting point, used on their own until that file exists.
// Rates are the weighted average discount rate, % a year, from https://pdmo.gov.np.
// A bill keeps its rate until it matures, so a new auction only matters to a
// record from its next rollover.
import { bsNumbersToIso } from "./headsUp.js";

const TBILL_RATES = [
  { date: "2026-09-22", rate: 1.0093 }, // Ashwin 6, 2083
  { date: "2026-12-22", rate: 0.6695 }, // Poush 7, 2083
];
const BUILT_IN_CHECKED = "2027-01-02";
const TERM_DAYS = 91;
const DAY_MS = 86400000;

// The built-in rates plus the auctions in tbill_rates.json, oldest first, and the
// day they were last checked. Anything unreadable in the file is left out.
function tbillRates(file) {
  const byDate = new Map(TBILL_RATES.map(r => [r.date, r]));
  for (const { date_bs, rate } of Array.isArray(file?.rates) ? file.rates : []) {
    const [y, m, d] = String(date_bs).split("-").map(Number);
    const date = bsNumbersToIso(y, m, d);
    if (date && Number.isFinite(rate) && rate > 0 && rate <= 20) byDate.set(date, { date, rate });
  }
  const checked = String(file?.checked_at || "").slice(0, 10);
  return {
    rates: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)),
    checkedAt: checked > BUILT_IN_CHECKED ? checked : BUILT_IN_CHECKED,
  };
}

function rateOn(ms, rates) {
  let row = rates[0];
  for (const r of rates) if (Date.parse(r.date) <= ms) row = r;
  return row;
}

// Rs. 1 put into a 91-day bill on `from` and rolled into a new one each time it
// matures. Returns its value on `to`, and the rate the current bill is earning.
function tbillGrowth(from, to, rates = TBILL_RATES) {
  const end = Date.parse(to);
  let start = Date.parse(from);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  let value = 1;
  for (;;) {
    const { date, rate } = rateOn(start, rates);
    const days = Math.max(0, Math.min(TERM_DAYS, (end - start) / DAY_MS));
    value *= 1 + (rate / 100) * (days / 365);
    if (days < TERM_DAYS) return { value, rate, rateDate: date };
    start += TERM_DAYS * DAY_MS;
  }
}

export { TBILL_RATES, tbillRates, tbillGrowth };
