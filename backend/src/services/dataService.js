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
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { parseCSVData, parseSectorCSV, parseIndexCSV, lastIndexPoint, parseTurnoverCSV } from "../data/csv.js";
import { MIN_UNIVERSE, isIsoDate } from "../data/validate.js";
import { isValidLedger } from "../quant/paperLedger.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.NEPSE_DATA_DIR || join(__dirname, "..", "..", "data");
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
const PAPER_LEDGER_OUT = join(DATA_DIR, "paper_ledger.json");
const TBILL_RATES_OUT = join(DATA_DIR, "tbill_rates.json");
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
let _paperLedger = null;
let _dataVersion = 0; // bumps whenever a file that feeds the model changes

function loadRaw() {
  if (_raw) return _raw;
  if (!existsSync(CSV_OUT) || !existsSync(SECTORS_OUT)) return null;
  const secMeta = parseSectorCSV(readFileSync(SECTORS_OUT, "utf8"));
  const raw = parseCSVData(readFileSync(CSV_OUT, "utf8"), secMeta);
  if (existsSync(INDEX_OUT)) {
    try {
      const indexText = readFileSync(INDEX_OUT, "utf8");
      raw.benchmarkReturns = parseIndexCSV(indexText, raw.dates);
      const lastPoint = lastIndexPoint(indexText, raw.dates);
      raw.benchmarkLastLevel = lastPoint.level;
      raw.benchmarkLastDate = lastPoint.date;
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

function loadPaperLedger() {
  if (_paperLedger) return _paperLedger;
  if (!existsSync(PAPER_LEDGER_OUT)) return null;
  try {
    const parsed = JSON.parse(readFileSync(PAPER_LEDGER_OUT, "utf8"));
    _paperLedger = parsed;
    return _paperLedger;
  } catch (e) {
    console.warn("[data] Failed to parse paper_ledger.json:", e.message);
    return null;
  }
}

// Null when missing or unreadable: the built-in rates are used instead
function loadTbillRates() {
  try {
    return JSON.parse(readFileSync(TBILL_RATES_OUT, "utf8"));
  } catch {
    return null;
  }
}

function invalidateRaw() {
  _raw = null;
  _fundamentals = null;
  _filingFeatures = null;
  _paperLedger = null;
  _dataVersion += 1;
}

function getDataVersion() { return _dataVersion; }

// ─── Default portfolio.csv ────────────────────────────────────────────────
const MAX_PORTFOLIO_ROWS = 2000;
const MAX_CSV_LINE_CHARS = 4000;

// Single pass over the characters. The regex this replaces re-scanned the rest
// of the line for every comma, so one long line could block the server for minutes.
function parseCSVLine(line) {
  const cols = [];
  let cur = "", quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { cur += '"'; i++; }
      else quoted = !quoted;
    } else if (ch === "," && !quoted) {
      cols.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

function parsePortfolioCSV(text) {
  const lines = text.trim().split(/\r?\n/, MAX_PORTFOLIO_ROWS + 1).map(l => l.slice(0, MAX_CSV_LINE_CHARS));
  if (lines.length < 2) return [];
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
  // Cloud Run is public: never serve a personal portfolio.csv that got deployed by accident.
  if (process.env.K_SERVICE) return [];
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
        return resolve("error");
      }
      console.log("[scraper] News pass done — nepse_news.json refreshed via scrape_news.py.");
      _dataVersion += 1;
      resolve("ok");
    });

    py.on("error", err => {
      console.warn("[scraper] News pass failed to start:", err.message);
      resolve("error");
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
        _dataVersion += 1;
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

const DEFAULT_REMOTE_DATA_BASE = "https://raw.githubusercontent.com/abhilekhkoirala/NEPSE-Quant/data-snapshot/data";
const IPO_OUT = join(DATA_DIR, "ipo_data.json");

function isRemoteSyncMode() {
  if (process.env.REMOTE_DATA_SYNC === "false") return false;
  return Boolean(process.env.K_SERVICE || process.env.REMOTE_DATA_BASE_URL || process.env.BRAIN2_FEATURES_URL);
}

function getRemoteDataBaseUrl() {
  const configured = (process.env.REMOTE_DATA_BASE_URL || "").trim().replace(/\/+$/, "");
  if (configured) return configured;
  return process.env.K_SERVICE ? DEFAULT_REMOTE_DATA_BASE : "";
}

function _isInklingFeatures(feat) {
  if (!feat || typeof feat !== "object") return false;
  const mode = String(feat.extractor_mode || "").toLowerCase();
  const count = Number(feat.extractor_counts?.inkling_2 || 0);
  return mode.startsWith("inkling-2") || count > 0;
}

// Keep in step with LLM_MAX_LAG_DAYS in .github/scripts/sync_filing_features.py
const LLM_FEATURES_MAX_LAG_MS = 7 * 86400_000;

// Guard against downgrading live Colab Inkling-2 extractions to deterministic fallback
// or overwriting a newer extraction timestamp with an older cached snapshot.
function shouldAcceptRemoteFilingFeatures(localFeat, remoteFeat, { force = false } = {}) {
  if (!remoteFeat || typeof remoteFeat !== "object" || !remoteFeat.nrbMacro) return false;
  if (force || !localFeat || typeof localFeat !== "object") return true;

  const localIsLLM = _isInklingFeatures(localFeat);
  const remoteIsLLM = _isInklingFeatures(remoteFeat);
  const localTs = Date.parse(localFeat.extracted_at || localFeat.date || "");
  const remoteTs = Date.parse(remoteFeat.extracted_at || remoteFeat.date || "");
  if (!Number.isFinite(remoteTs)) return !Number.isFinite(localTs) && (remoteIsLLM || !localIsLLM);
  if (!Number.isFinite(localTs)) return remoteIsLLM || !localIsLLM;

  // Inkling-2 wins over the deterministic parser, unless Colab stopped
  // running: after that many days fresh deterministic data beats a frozen LLM file.
  if (localIsLLM && !remoteIsLLM) return remoteTs - localTs > LLM_FEATURES_MAX_LAG_MS;
  if (remoteIsLLM && !localIsLLM) return localTs - remoteTs <= LLM_FEATURES_MAX_LAG_MS;
  return remoteTs >= localTs;
}

// Files the quant pipeline reads. The ledger and IPO list are display-only.
const MODEL_INPUT_FILES = [
  "nepse_prices.csv", "nepse_sectors.csv", "nepse_index.csv", "nepse_turnover.csv",
  "nepse_fundamentals.json", "nepse_news.json", "nepse_filing_features.json",
];

let _remoteSyncRunning = false;
let _lastRemoteSync = null;

function getRemoteSyncStatus() {
  return {
    enabled: isRemoteSyncMode(),
    running: _remoteSyncRunning,
    baseUrl: getRemoteDataBaseUrl() || null,
    brain2Override: Boolean((process.env.BRAIN2_FEATURES_URL || "").trim()),
    lastSync: _lastRemoteSync,
  };
}

function _writeAtomic(destPath, content) {
  ensureDataDir();
  const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, destPath);
}

async function _fetchText(url, timeoutMs = 15_000, fetchImpl = fetch) {
  const res = await fetchImpl(url, {
    headers: { "User-Agent": "NEPSE-Quant-Sync/1.0", "Cache-Control": "no-cache" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.text();
}

function shouldAcceptRemotePaperLedger(localLedger, remoteLedger, { force = false } = {}) {
  if (!isValidLedger(remoteLedger)) return false;
  if (force || !localLedger || typeof localLedger !== "object" || !isIsoDate(localLedger.lastDate)) return true;
  // The track record only ever grows: a shorter one means it was wiped or reset.
  if ((remoteLedger.sessions || 0) < (localLedger.sessions || 0)) return false;
  // A format upgrade may move dates back by a day, so it skips the date check.
  if ((remoteLedger.version || 1) > (localLedger.version || 1)) return true;
  if ((remoteLedger.version || 1) < (localLedger.version || 1)) return false;
  return remoteLedger.lastDate >= localLedger.lastDate;
}

const CORE_CSVS = ["nepse_prices.csv", "nepse_sectors.csv", "nepse_index.csv", "nepse_turnover.csv"];

function _csvLastDate(text) {
  return text.trimEnd().split(/\r?\n/).pop().split(",")[0].trim();
}

// The four market CSVs come from one scrape and only make sense together.
// `texts` maps file name to the content that would be on disk after the sync.
function findCoreCsvMismatch(texts) {
  const header = name => texts[name].split(/\r?\n/, 1)[0].split(",").slice(1).map(h => h.trim());
  const prices = texts["nepse_prices.csv"];
  if (!prices) return "nepse_prices.csv is missing";
  const lastDate = _csvLastDate(prices);
  if (!isIsoDate(lastDate)) return `nepse_prices.csv ends with an invalid date (${lastDate.slice(0, 20)})`;
  const tickers = header("nepse_prices.csv");
  if (tickers.length < MIN_UNIVERSE) return `nepse_prices.csv has only ${tickers.length} tickers`;
  if (texts["nepse_turnover.csv"]) {
    if (_csvLastDate(texts["nepse_turnover.csv"]) !== lastDate) return "nepse_turnover.csv and nepse_prices.csv end on different dates";
  }
  if (texts["nepse_sectors.csv"]) {
    const known = new Set(texts["nepse_sectors.csv"].split(/\r?\n/).slice(1).map(l => l.split(",")[0].trim()));
    const unmapped = tickers.filter(t => !known.has(t)).length;
    if (unmapped > tickers.length * 0.1) return `${unmapped} tickers have no row in nepse_sectors.csv`;
  }
  return null;
}

function _validateRemoteFile(filename, text, localFilingFeatures, localPaperLedger, force) {
  const trimmed = (text || "").trim();
  if (!trimmed) return { ok: false, reason: "empty" };

  if (filename.endsWith(".csv")) {
    const lines = trimmed.split(/\r?\n/);
    const minLines = filename === "nepse_sectors.csv" ? 10 : 50;
    if (lines.length < minLines || !lines[0].includes(",")) {
      return { ok: false, reason: `too_short (${lines.length} lines)` };
    }
    return { ok: true };
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (e) {
    return { ok: false, reason: `invalid_json (${e.message})` };
  }

  if (filename === "nepse_filing_features.json") {
    if (!shouldAcceptRemoteFilingFeatures(localFilingFeatures, parsed, { force })) {
      return { ok: false, reason: "kept_newer_or_llm_local" };
    }
  } else if (filename === "paper_ledger.json") {
    if (!shouldAcceptRemotePaperLedger(localPaperLedger, parsed, { force })) {
      return { ok: false, reason: "kept_newer_ledger" };
    }
  } else if (filename === "tbill_rates.json") {
    if (!Array.isArray(parsed?.rates)) return { ok: false, reason: "missing_rates_array" };
  } else if (filename === "nepse_news.json") {
    if (!parsed || !Array.isArray(parsed.items)) return { ok: false, reason: "missing_items_array" };
  } else if (!parsed || typeof parsed !== "object") {
    return { ok: false, reason: "not_object" };
  }
  return { ok: true };
}

async function syncRemoteData({
  baseUrl = getRemoteDataBaseUrl(),
  brain2Url = (process.env.BRAIN2_FEATURES_URL || "").trim(),
  onlyFiles = null,
  force = false,
  fetchImpl = fetch,
} = {}) {
  if (_remoteSyncRunning) {
    return { ok: true, status: "already_running", updatedFiles: [], skippedFiles: [], errors: [] };
  }
  if (!baseUrl && !brain2Url) {
    return { ok: false, status: "not_configured", updatedFiles: [], skippedFiles: [], errors: [] };
  }

  _remoteSyncRunning = true;
  const updatedFiles = [];
  const skippedFiles = [];
  const errors = [];
  const staged = [];
  const targets = [
    { name: "nepse_prices.csv", path: CSV_OUT, url: baseUrl ? `${baseUrl}/nepse_prices.csv` : "" },
    { name: "nepse_sectors.csv", path: SECTORS_OUT, url: baseUrl ? `${baseUrl}/nepse_sectors.csv` : "" },
    { name: "nepse_index.csv", path: INDEX_OUT, url: baseUrl ? `${baseUrl}/nepse_index.csv` : "" },
    { name: "nepse_turnover.csv", path: TURNOVER_OUT, url: baseUrl ? `${baseUrl}/nepse_turnover.csv` : "" },
    { name: "nepse_fundamentals.json", path: FUNDAMENTALS_OUT, url: baseUrl ? `${baseUrl}/nepse_fundamentals.json` : "" },
    { name: "nepse_news.json", path: NEWS_OUT, url: baseUrl ? `${baseUrl}/nepse_news.json` : "" },
    { name: "ipo_data.json", path: IPO_OUT, url: baseUrl ? `${baseUrl}/ipo_data.json` : "" },
    { name: "paper_ledger.json", path: PAPER_LEDGER_OUT, url: baseUrl ? `${baseUrl}/paper_ledger.json` : "" },
    { name: "tbill_rates.json", path: TBILL_RATES_OUT, url: baseUrl ? `${baseUrl}/tbill_rates.json` : "" },
    {
      name: "nepse_filing_features.json",
      path: FILINGS_FEATURES_OUT,
      url: brain2Url || (baseUrl ? `${baseUrl}/nepse_filing_features.json` : ""),
    },
  ].filter(t => t.url && (!onlyFiles || onlyFiles.includes(t.name)));

  const localFilingFeatures = loadFilingFeatures();
  const localPaperLedger = loadPaperLedger();

  try {
    await Promise.all(targets.map(async t => {
      try {
        const text = await _fetchText(t.url, 15_000, fetchImpl);
        const check = _validateRemoteFile(t.name, text, localFilingFeatures, localPaperLedger, force);
        if (!check.ok) {
          skippedFiles.push({ file: t.name, reason: check.reason });
          return;
        }
        staged.push({ ...t, text });
      } catch (err) {
        errors.push({ file: t.name, error: err.message });
      }
    }));

    // Write the market CSVs all together or not at all, so prices never sit next
    // to turnover, sectors or an index from another day.
    const coreWanted = targets.filter(t => CORE_CSVS.includes(t.name));
    const coreStaged = staged.filter(t => CORE_CSVS.includes(t.name));
    let coreOk = true;
    if (coreWanted.length > 0) {
      const texts = {};
      for (const t of coreStaged) texts[t.name] = t.text;
      const notFetched = coreWanted.filter(t => !(t.name in texts)).map(t => t.name);
      const problem = notFetched.length > 0 ? `missing ${notFetched.join(", ")}` : findCoreCsvMismatch(texts);
      if (problem) {
        coreOk = false;
        for (const t of coreStaged) skippedFiles.push({ file: t.name, reason: `core_set_incomplete (${problem})` });
        errors.push({ file: "market CSVs", error: `kept the previous files: ${problem}` });
      }
    }

    for (const t of staged) {
      if (!coreOk && CORE_CSVS.includes(t.name)) continue;
      // Skip redundant disk write when file content is byte-identical
      if (existsSync(t.path)) {
        try {
          if (readFileSync(t.path, "utf8") === t.text) {
            skippedFiles.push({ file: t.name, reason: "unchanged" });
            continue;
          }
        } catch { /* fall through to write */ }
      }
      _writeAtomic(t.path, t.text);
      updatedFiles.push(t.name);
    }

    if (updatedFiles.some(f => MODEL_INPUT_FILES.includes(f))) {
      invalidateRaw();
    }
    if (updatedFiles.includes("paper_ledger.json")) _paperLedger = null;
    if (updatedFiles.length > 0) {
      console.log(`[sync] Updated ${updatedFiles.length} live data file(s): ${updatedFiles.join(", ")}`);
    }

    // Market CSVs decide the outcome when they were asked for; otherwise any error counts.
    const ok = coreWanted.length > 0 ? coreOk : errors.length === 0;
    const summary = {
      ok,
      status: !ok ? "failed" : errors.length > 0 ? "partial" : updatedFiles.length > 0 ? "updated" : "up_to_date",
      at: new Date().toISOString(),
      updatedFiles,
      skippedFiles,
      errors,
    };
    _lastRemoteSync = summary;
    return summary;
  } finally {
    _remoteSyncRunning = false;
  }
}

let filingsRunning = false;

async function runFilingsRefresh() {
  if (isRemoteSyncMode()) {
    const res = await syncRemoteData({ onlyFiles: ["nepse_filing_features.json"] });
    return res.ok ? "ok" : "error";
  }
  if (filingsRunning) {
    console.log("[filings] Filings refresh already running, skipping.");
    return "already_running";
  }
  filingsRunning = true;
  try {
    console.log("[filings] Scraping NRB PDFs & Merolagani announcements...");
    // S3/M11: Exit code 2 means partial outage where last good data was carried forward
    const scraped = await _spawnPythonStep(FILINGS_SCRAPER, "scrape_filings.py", [0, 2]);
    if (!scraped) return "error";
    const extracted = await _spawnPythonStep(FEATURES_EXTRACTOR, "extract_features.py", [0]);
    if (!extracted) return "error";
    _filingFeatures = null;
    _dataVersion += 1;
    return "ok";
  } finally {
    filingsRunning = false;
  }
}

function isFilingsScraperRunning() { return filingsRunning || _remoteSyncRunning; }

function runScraper() {
  if (isRemoteSyncMode()) {
    return syncRemoteData().then(res => {
      if (res.status === "already_running") return "already_running";
      if (!res.ok) throw new Error(`Remote data sync failed: ${res.errors.map(e => `${e.file}: ${e.error}`).join("; ")}`);
      return "ok";
    });
  }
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

function isScraperRunning() { return scraperRunning || _remoteSyncRunning; }

// ─── News-only refresh (POST /api/news/refresh) ───────────────────────────
let newsScraperRunning = false;

function runNewsOnlyRefresh() {
  if (isRemoteSyncMode()) {
    return syncRemoteData({ onlyFiles: ["nepse_news.json"] }).then(res =>
      res.status === "already_running" ? "already_running" : res.ok ? "ok" : "error");
  }
  if (newsScraperRunning) {
    console.log("[scraper] News-only refresh already running, skipping.");
    return Promise.resolve("already_running");
  }
  newsScraperRunning = true;
  console.log("[scraper] Starting news-only refresh...");
  return runNewsScraper().finally(() => { newsScraperRunning = false; });
}

function isNewsScraperRunning() { return newsScraperRunning || _remoteSyncRunning; }

export {
  DATA_DIR, CSV_OUT, SECTORS_OUT, INDEX_OUT, TURNOVER_OUT, FUNDAMENTALS_OUT, FILINGS_FEATURES_OUT, PAPER_LEDGER_OUT, NEWS_OUT, IPO_OUT, PORTFOLIO_FILE,
  DEFAULT_REMOTE_DATA_BASE, MODEL_INPUT_FILES,
  getDataVersion, findCoreCsvMismatch,
  loadRaw, loadFundamentals, loadFilingFeatures, loadPaperLedger, loadTbillRates, invalidateRaw, loadDefaultPortfolio, parsePortfolioCSV,
  isRemoteSyncMode, syncRemoteData, getRemoteSyncStatus, shouldAcceptRemoteFilingFeatures, shouldAcceptRemotePaperLedger,
  runScraper, isScraperRunning,
  runFundamentalsScraper, shouldRefreshFundamentals,
  runFilingsRefresh, isFilingsScraperRunning,
  runNewsOnlyRefresh, isNewsScraperRunning,
};