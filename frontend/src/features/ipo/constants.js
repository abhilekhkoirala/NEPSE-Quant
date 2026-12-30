const STATUS_LABELS = { open: "Open", upcoming: "Upcoming", approved: "Approved", allotment: "Allotment", closed: "Closed", unknown: "Unknown" };

// The scraped feed blends three sources (NepseAlpha, SEBON, Merolagani)
// with inconsistent status strings — some wrapped in the source site's
// own HTML (e.g. "<span style=\"color:#E81E62\">Closed</span>"), some
// blank. normalizeStatus() strips markup and buckets to one of the
// categories above so a status the scraper didn't clean up still gets a
// sensible label instead of showing raw HTML as text.
function normalizeStatus(raw) {
  const clean = String(raw || "").replace(/<[^>]*>/g, "").trim().toLowerCase();
  if (clean.includes("open")) return "open";
  if (clean.includes("upcoming")) return "upcoming";
  if (clean.includes("approved")) return "approved";
  if (clean.includes("allotment")) return "allotment";
  if (clean.includes("closed")) return "closed";
  return "unknown";
}

// Strips the same source-site HTML markup from any text field it turns
// up in (open/close dates from NepseAlpha carry it too).
function stripHtml(raw) {
  return String(raw ?? "").replace(/<[^>]*>/g, "").trim();
}

export { STATUS_LABELS, normalizeStatus, stripHtml };
