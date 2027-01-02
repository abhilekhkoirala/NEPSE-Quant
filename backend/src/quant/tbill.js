// What money left in Nepal government 91-day T-bills would have become.
// Used only as a comparison for the live record: the model itself earns 0% on cash.
//
// To update: add a row when PDMO publishes a new 91-day auction (weighted average
// discount rate, % a year). Results: https://pdmo.gov.np, "T-bills auction result".
// A bill keeps its rate until it matures, so a new row only matters to a record
// from its next rollover.
const TBILL_RATES = [
  { date: "2026-09-22", rate: 1.0093 }, // Ashwin 6, 2083
  { date: "2026-12-22", rate: 0.6695 }, // Poush 7, 2083
];
const TERM_DAYS = 91;
const DAY_MS = 86400000;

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

export { TBILL_RATES, tbillGrowth };
