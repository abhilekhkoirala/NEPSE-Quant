// Reads the scraped news feed. Moved from the GET /api/news handler in
// server.js — same file, same shape. Cached by file time, and a damaged or
// half-written file returns the last good feed instead of failing the request.
import { readFileSync, statSync } from "fs";
import { join } from "path";
import { DATA_DIR } from "./dataService.js";

const NEWS_OUT = join(DATA_DIR, "nepse_news.json");

let _cached = null; // { key, data }

function loadNews() {
  let stat;
  try {
    stat = statSync(NEWS_OUT);
  } catch {
    console.warn("[news] nepse_news.json not found at:", NEWS_OUT, "— run scrape_nepse.py first");
    return { items: [], error: "Run scrape_nepse.py to populate nepse_news.json" };
  }
  const key = `${stat.mtimeMs}:${stat.size}`;
  if (_cached?.key === key) return _cached.data;
  try {
    const data = JSON.parse(readFileSync(NEWS_OUT, "utf8"));
    if (!data || !Array.isArray(data.items)) throw new Error("no items list");
    _cached = { key, data };
    return data;
  } catch (err) {
    console.warn("[news] nepse_news.json is unreadable:", err.message);
    return _cached?.data ?? { items: [], error: "The news file could not be read" };
  }
}

export { loadNews };
