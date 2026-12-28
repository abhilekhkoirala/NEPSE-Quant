// Owns all on-disk state: the scraped price/sector CSVs, the default
// portfolio.csv, and the Python scraper subprocess + daily scheduler. This
// is the direct move of what used to live inline in server.js — same
// spawn/scheduler mechanics, same file layout, reorganized into one place
// so routes don't touch the filesystem directly.
//
// One real bug fixed in the move: the original server.js pointed BOTH the
// daily scheduler and the manual "refresh" button at scrape_news.py, which
// only ever writes nepse_news.json. It never actually refreshed
// nepse_prices.csv — the check that followed it (`existsSync(CSV_OUT)`)
// only ever passed because an old prices CSV happened to still be on
// disk from some earlier manual run of scrape_nepse.py. Both triggers now
// point at scrape_nepse.py (which writes prices + sectors, and a *basic*
// news pass) for the CSVs, followed by a best-effort run of the richer,
// dependency-free scrape_news.py (6 sources vs. scrape_nepse.py's 2, and
// no beautifulsoup4 requirement) to overwrite nepse_news.json with better
// data. If the news pass fails for any reason, the refresh still succeeds
// — price/sector data is the critical path, news is best-effort on top.
import { spawn } from "child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { parseCSVData, parseSectorCSV, parseIndexCSV, parseTurnoverCSV } from "../data/csv.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, "..", "..", "data");
const SCRAPERS_DIR = join(__dirname, "..", "..", "scrapers");

function ensureDataDir() {
  if (!existsSync(DATA_DIR)) {
    mkdirSync(DATA_DIR, { recursive: true });
  }
}

const CSV_OUT = join(DATA_DIR, "nepse_prices.csv");
const SECTORS_OUT = join(DATA_DIR, "nepse_sectors.csv");
const INDEX_OUT = join(DATA_DIR, "nepse_index.csv");
const TURNOVER_OUT = join(DATA_DIR, "nepse_turnover.csv");
const FUNDAMENTALS_OUT = join(DATA_DIR, "nepse_fundamentals.json");
const FILINGS_FEATURES_OUT = join(DATA_DIR, "nepse_filing_features.json");
const NEWS_OUT = join(DATA_DIR, "nepse_news.json");
const PORTFOLIO_FILE = join(DATA_DIR, "portfolio.csv");
const PRICE_SCRAPER = join(SCRAPERS_DIR, "scrape_nepse.py");
const NEWS_SCRAPER = join(SCRAPERS_DIR, "scrape_news.py");
const FUNDAMENTALS_SCRAPER = join(SCRAPERS_DIR, "scrape_fundamentals.py");
const FILINGS_SCRAPER = join(SCRAPERS_DIR, "scrape_filings.py");
const FEATURES_EXTRACTOR = join(__dirname, "..", "..", "ml", "extract_features.py");

// ─── Raw price/sector/index/turnover data, cached until the next successful scrape ──
let _raw = null;
let _fundamentals = null;
let _filingFeatures = null;

function loadRaw() {
  if (_raw) return _raw;
  if (!existsSync(CSV_OUT) || !existsSync(SECTORS_OUT)) return null;
  const secMeta = parseSectorCSV(readFileSync(SECTORS_OUT, "utf8"));
  const raw = parseCSVData(readFileSync(CSV_OUT, "utf8"), secMeta);
  if (existsSync(INDEX_OUT)) {
    try {
      raw.benchmarkReturns = parseIndexCSV(readFileSync(INDEX_OUT, "utf8"), raw.dates);
    } catch (e) {
      console.warn("[data] Failed to parse nepse_index.csv:", e.message);
    }
  }
  if (existsSync(TURNOVER_OUT)) {
    try {
      raw.turnover = parseTurnoverCSV(readFileSync(TURNOVER_OUT, "utf8"), raw.tickers, raw.dates);
    } catch (e) {
      console.warn("[data] Failed to parse nepse_turnover.csv:", e.message);
    }
  }
  _raw = raw;
  return _raw;
}

function loadFundamentals() {
  if (_fundamentals) return _fundamentals;
  if (!existsSync(FUNDAMENTALS_OUT)) return null;
  try {
    const parsed = JSON.parse(readFileSync(FUNDAMENTALS_OUT, "utf8"));
    _fundamentals = parsed;
    return _fundamentals;
  } catch (e) {
    console.warn("[data] Failed to parse nepse_fundamentals.json:", e.message);
    return null;
  }
}

function loadFilingFeatures() {
  if (_filingFeatures) return _filingFeatures;
  if (!existsSync(FILINGS_FEATURES_OUT)) return null;
  try {
    const parsed = JSON.parse(readFileSync(FILINGS_FEATURES_OUT, "utf8"));
    _filingFeatures = parsed;
    return _filingFeatures;
  } catch (e) {
    console.warn("[data] Failed to parse nepse_filing_features.json:", e.message);
    return null;
  }
}

function invalidateRaw() {
  _raw = null;
  _fundamentals = null;
  _filingFeatures = null;
}

// ─── Default portfolio.csv ────────────────────────────────────────────────
function parsePortfolioCSV(text) {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const parseCSVLine = line => line.split(/,(?=(?:(?:[^"]*"){2})*[^"]*$)/).map(c => c.trim().replace(/^"|"$/g, ""));
  const headers = parseCSVLine(lines[0]).map(h => h.toLowerCase());
  const scripIdx = headers.findIndex(h => h === "scrip" || h === "symbol");
  const qtyIdx = headers.findIndex(h => h === "current balance" || h === "quantity" || h === "units");
  if (scripIdx === -1 || qtyIdx === -1) return [];

  // C9/S2: Optional cost-basis (WACC) & holding-period columns (strip thousands commas before parseFloat)
  const waccIdx = headers.findIndex(h => ["wacc", "avg cost", "avg_cost", "buy price", "buy_price", "purchase price", "cost basis"].includes(h));
  const daysIdx = headers.findIndex(h => ["holding days", "holding_days", "days held", "days_held"].includes(h));
  const parseNum = raw => parseFloat(String(raw ?? "").replace(/,/g, "").trim());

  return lines.slice(1)
    .map(l => {
      const cols = parseCSVLine(l);
      const item = { symbol: cols[scripIdx]?.toUpperCase(), quantity: parseNum(cols[qtyIdx]) };
      if (waccIdx !== -1) {
        const w = parseNum(cols[waccIdx]);
        if (Number.isFinite(w) && w > 0) item.wacc = w;
      }
      if (daysIdx !== -1) {
        const d = parseNum(cols[daysIdx]);
        if (Number.isFinite(d) && d >= 0) item.holdingDays = d;
      }
      return item;
    })
    .filter(p => p.symbol && p.symbol !== "TOTAL :" && !isNaN(p.quantity) && p.quantity > 0);
}

function loadDefaultPortfolio() {
  if (!existsSync(PORTFOLIO_FILE)) return [];
  return parsePortfolioCSV(readFileSync(PORTFOLIO_FILE, "utf8"));
}

// ─── Scraper subprocess ───────────────────────────────────────────────────
let scraperRunning = false;

function runPriceScraper() {
  return new Promise((resolve, reject) => {
    ensureDataDir();
    const py = spawn("python3", [PRICE_SCRAPER], { cwd: DATA_DIR });

    py.stdout.on("data", d => process.stdout.write(d.toString()));
    py.stderr.on("data", d => process.stderr.write(d.toString()));

    py.on("close", code => {
      if (code !== 0) return reject(new Error(`Price scraper exited with code ${code}`));
      if (!existsSync(CSV_OUT)) return reject(new Error("CSV not found after scrape"));
      resolve("ok");
    });

    py.on("error", reject);
  });
}

function runNewsScraper() {
  return new Promise(resolve => {
    ensureDataDir();
    const py = spawn("python3", [NEWS_SCRAPER], { cwd: DATA_DIR });

    py.stdout.on("data", d => process.stdout.write(d.toString()));
    py.stderr.on("data", d => process.stderr.write(d.toString()));

    py.on("close", code => {
      if (code !== 0 || !existsSync(NEWS_OUT)) {
        console.warn("[scraper] News pass failed (exit code", code, ") — keeping existing nepse_news.json.");
      } else {
        console.log("[scraper] News pass done — nepse_news.json refreshed via scrape_news.py.");
      }
      resolve();
    });

    py.on("error", err => {
      console.warn("[scraper] News pass failed to start:", err.message);
      resolve();
    });
  });
}

function runFundamentalsScraper() {
  return new Promise(resolve => {
    ensureDataDir();
    const py = spawn("python3", [FUNDAMENTALS_SCRAPER], { cwd: DATA_DIR });

    py.stdout.on("data", d => process.stdout.write(d.toString()));
    py.stderr.on("data", d => process.stderr.write(d.toString()));

    py.on("close", code => {
      if (code !== 0 || !existsSync(FUNDAMENTALS_OUT)) {
        console.warn("[scraper] Fundamentals pass failed (exit code", code, ") — keeping existing snapshot.");
      } else {
        _fundamentals = null;
        console.log("[scraper] Fundamentals pass done — nepse_fundamentals.json refreshed.");
      }
      resolve();
    });

    py.on("error", err => {
      console.warn("[scraper] Fundamentals pass failed to start:", err.message);
      resolve();
    });
  });
}

function shouldRefreshFundamentals(maxAgeDays = 7) {
  if (!existsSync(FUNDAMENTALS_OUT)) return true;
  try {
    const ageMs = Date.now() - statSync(FUNDAMENTALS_OUT).mtimeMs;
    return ageMs > maxAgeDays * 86400 * 1000;
  } catch {
    return true;
  }
}

function _spawnPythonStep(scriptPath, label, acceptedCodes = [0]) {
  return new Promise(resolve => {
    ensureDataDir();
    const py = spawn("python3", [scriptPath], { cwd: DATA_DIR });
    py.stdout.on("data", d => process.stdout.write(d.toString()));
    py.stderr.on("data", d => process.stderr.write(d.toString()));
    py.on("close", code => {
      const ok = acceptedCodes.includes(code);
      if (code !== 0) {
        console.warn(`[filings] ${label} exited with code ${code}${ok ? " (partial outage — continuing with carried-forward data)" : ""}`);
      }
      resolve(ok);
    });
    py.on("error", err => {
      console.warn(`[filings] ${label} failed to start:`, err.message);
      resolve(false);
    });
  });
}

let filingsRunning = false;

async function runFilingsRefresh() {
  if (filingsRunning) {
    console.log("[filings] Filings refresh already running, skipping.");
    return "already_running";
  }
  filingsRunning = true;
  try {
    console.log("[filings] Scraping NRB PDFs & Merolagani announcements...");
    // S3/M11: Exit code 2 means partial outage where last good data was carried forward
    const scraped = await _spawnPythonStep(FILINGS_SCRAPER, "scrape_filings.py", [0, 2]);
    if (scraped) {
      await _spawnPythonStep(FEATURES_EXTRACTOR, "extract_features.py", [0]);
      _filingFeatures = null;
    }
    return scraped ? "ok" : "error";
  } finally {
    filingsRunning = false;
  }
}

function isFilingsScraperRunning() { return filingsRunning; }

function runScraper() {
  if (scraperRunning) {
    console.log("[scheduler] Scraper already running, skipping.");
    return Promise.resolve("already_running");
  }
  scraperRunning = true;
  console.log("[scraper] Starting NEPSE scraper...");

  return runPriceScraper()
    .then(async () => {
      invalidateRaw();
      console.log("[scraper] Done — CSV written to", CSV_OUT);
      await runNewsScraper();
      return "ok";
    })
    .finally(() => { scraperRunning = false; });
}

function isScraperRunning() { return scraperRunning; }

// ─── News-only refresh (POST /api/news/refresh) ───────────────────────────
let newsScraperRunning = false;

function runNewsOnlyRefresh() {
  if (newsScraperRunning) {
    console.log("[scraper] News-only refresh already running, skipping.");
    return Promise.resolve("already_running");
  }
  newsScraperRunning = true;
  console.log("[scraper] Starting news-only refresh...");
  return runNewsScraper().finally(() => { newsScraperRunning = false; });
}

function isNewsScraperRunning() { return newsScraperRunning; }

export {
  DATA_DIR, CSV_OUT, SECTORS_OUT, INDEX_OUT, TURNOVER_OUT, FUNDAMENTALS_OUT, FILINGS_FEATURES_OUT, NEWS_OUT, PORTFOLIO_FILE,
  loadRaw, loadFundamentals, loadFilingFeatures, invalidateRaw, loadDefaultPortfolio, parsePortfolioCSV,
  runScraper, isScraperRunning,
  runFundamentalsScraper, shouldRefreshFundamentals,
  runFilingsRefresh, isFilingsScraperRunning,
  runNewsOnlyRefresh, isNewsScraperRunning,
};