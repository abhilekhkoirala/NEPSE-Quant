// Dates arrive from the API as plain "YYYY-MM-DD" trading days. Format them
// in UTC so they never slip a day in the reader's own time zone.
function shortDate(iso, withYear = false) {
  if (!iso) return null;
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00Z`);
  if (isNaN(d)) return null;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(withYear ? { year: "numeric" } : {}), timeZone: "UTC" });
}

function monthYear(iso) {
  if (!iso) return "";
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00Z`);
  return isNaN(d) ? "" : d.toLocaleDateString("en-US", { month: "short", year: "2-digit", timeZone: "UTC" });
}

function monthOfYear(iso) {
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00Z`);
  return isNaN(d) ? "" : d.toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
}

function safeUrl(u) {
  return typeof u === "string" && /^https?:\/\//i.test(u.trim()) ? u.trim() : null;
}

export { shortDate, monthYear, monthOfYear, safeUrl };
