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

// "+1.4%" or "−0.7%", and plain "0%" when it rounds to nothing.
function signedPct(v, digits = 1) {
  if (!Number.isFinite(v)) return "—";
  const text = Math.abs(v).toFixed(digits);
  return Number(text) === 0 ? "0%" : `${v > 0 ? "+" : "−"}${text}%`;
}

function safeUrl(u) {
  return typeof u === "string" && /^https?:\/\//i.test(u.trim()) ? u.trim() : null;
}

export { shortDate, monthYear, monthOfYear, signedPct, safeUrl };
