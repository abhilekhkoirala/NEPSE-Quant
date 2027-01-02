import { shortDate } from "./format.js";

const DAY = 86400000;
const NEPAL_OFFSET = (5 * 60 + 45) * 60000;
const MISSED = 3; // one or two missing trading days are usually a public holiday

// Weekdays after `asOfDate` and before today in Nepal. NEPSE trades Monday to Friday.
function missedWeekdays(asOfDate, now = Date.now()) {
  const last = Date.parse(`${asOfDate}T00:00:00Z`);
  const today = Math.floor((now + NEPAL_OFFSET) / DAY) * DAY;
  let n = 0;
  for (let d = last + DAY; d < today; d += DAY) if (![0, 6].includes(new Date(d).getUTCDay())) n++;
  return n;
}

// One sentence when the prices on screen may not be the newest, otherwise null.
function oldPricesNotice({ asOfDate, updateFailed }, now = Date.now()) {
  if (!asOfDate) return null;
  const date = shortDate(asOfDate);
  if (updateFailed) return `The newest prices could not be downloaded, so everything here uses prices from ${date}. Reload the page in a minute to try again.`;
  if (missedWeekdays(asOfDate, now) >= MISSED) return `These prices are old. They are from ${date}, so NEPSE has been closed for some days or the daily update has failed.`;
  return null;
}

export { oldPricesNotice, missedWeekdays };
