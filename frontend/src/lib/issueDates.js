// IPO notices give dates in English ("2026-12-28", "Dec 28, 2026") or in the
// Nepali calendar ("17 Poush 2083 BS"). Returns a UTC Date, or null when the
// text can't be read with certainty.
const BS_MONTHS = ["baishakh", "jestha", "ashadh", "shrawan", "bhadra", "ashwin", "kartik", "mangsir", "poush", "magh", "falgun", "chaitra"];
const BS_ALIASES = {
  baisakh: "baishakh", jeth: "jestha", asar: "ashadh", ashar: "ashadh", asadh: "ashadh", saun: "shrawan", sawan: "shrawan", shravan: "shrawan",
  bhadau: "bhadra", asoj: "ashwin", ashoj: "ashwin", aswin: "ashwin", mangshir: "mangsir", marga: "mangsir", push: "poush", paush: "poush",
  phalgun: "falgun", fagun: "falgun", chait: "chaitra",
};
// Days in each month of the Nepali calendar. 1 Baishakh 2082 was 14 April 2025.
const BS_START = Date.UTC(2025, 3, 14);
const BS_DAYS = {
  2082: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30],
  2083: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30],
  2084: [31, 31, 32, 31, 31, 30, 30, 30, 29, 30, 30, 30],
  2085: [31, 32, 31, 32, 30, 31, 30, 30, 29, 30, 30, 30],
};
const DAY = 86400000;

function fromNepali(year, month, day) {
  if (!BS_DAYS[year] || month < 0 || day < 1 || day > BS_DAYS[year][month]) return null;
  let days = day - 1;
  for (let y = 2082; y < year; y++) days += BS_DAYS[y].reduce((a, d) => a + d, 0);
  for (let m = 0; m < month; m++) days += BS_DAYS[year][m];
  return new Date(BS_START + days * DAY);
}

function parseIssueDate(text) {
  const s = String(text ?? "").replace(/<[^>]*>/g, "").trim();
  const nepali = s.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+),?\s+(20[78]\d)\b/);
  if (nepali) {
    const name = nepali[2].toLowerCase();
    return fromNepali(+nepali[3], BS_MONTHS.indexOf(BS_ALIASES[name] || name), +nepali[1]);
  }
  const year = Number((s.match(/\b(20\d{2})\b/) || [])[1]);
  if (!year || year > 2050) return null;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return new Date(Date.UTC(+iso[1], +iso[2] - 1, +iso[3]));
  const d = new Date(`${s} UTC`);
  return isNaN(d) ? null : d;
}

// Notices often name the days only in their text: "from 28th Poush - 4th Magh,
// 2083" or "from 17th - 22nd Poush, 2083".
function parseIssueRange(text) {
  const m = String(text ?? "").match(/from\s+(\d{1,2})(?:st|nd|rd|th)?\s*([A-Za-z]+)?\s*(?:-|–|to)\s*(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+),?\s+(20\d{2})/i);
  if (!m) return null;
  const [, d1, m1, d2, m2, year] = m;
  const close = parseIssueDate(`${d2} ${m2} ${year}`);
  let open = parseIssueDate(`${d1} ${m1 || m2} ${year}`);
  if (open && close && open > close) open = parseIssueDate(`${d1} ${m1 || m2} ${year - 1}`);
  return open && close && open <= close ? { open, close } : null;
}

export { parseIssueDate, parseIssueRange };
