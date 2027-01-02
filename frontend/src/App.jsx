import { useState, useEffect, useCallback } from "react";
import { K, SP, RADIUS } from "./components/common/theme.js";
import { NavItem } from "./components/navigation/NavItem.jsx";
import { PhoneMenu } from "./components/navigation/PhoneMenu.jsx";
import { PageError } from "./components/layout/PageError.jsx";
import { Loading } from "./components/layout/Loading.jsx";
import { Today } from "./features/today/Today.jsx";
import { BacktestPage } from "./features/backtests/BacktestPage.jsx";
import { shortDate } from "./lib/format.js";
import { saveLastVisit } from "./lib/lastVisit.js";
import { Signals } from "./features/signals/Signals.jsx";
import { Regime } from "./features/regime/Regime.jsx";
import { PortfolioPage } from "./features/portfolio/PortfolioPage.jsx";
import { AccountPage } from "./features/account/AccountPage.jsx";
import { IPOTab } from "./features/ipo/IPOTab.jsx";
import { AIAnalysis } from "./features/ai/AIAnalysis.jsx";
import { StockTearsheet } from "./features/stock/StockTearsheet.jsx";
import stocksApi from "./lib/api/stocks.js";
import signalsApi from "./lib/api/signals.js";
import regimeApi from "./lib/api/regime.js";
import backtestsApi from "./lib/api/backtests.js";
import newsApi from "./lib/api/news.js";
import portfolioApi from "./lib/api/portfolio.js";
import accountApi from "./lib/api/account.js";
import { oldPricesNotice } from "./lib/freshness.js";
import { DEFAULT_PARAMS } from "./lib/api/defaultParams.js";

const TABS = [
  { id: "today", navLabel: "Today" },
  { id: "signals", navLabel: "Signals" },
  { id: "regime", navLabel: "Regime" },
  { id: "portfolio", navLabel: "Portfolio" },
  { id: "backtest", navLabel: "Backtest" },
  { id: "ipo", navLabel: "IPO" },
  { id: "analyst", navLabel: "Analyst" },
];

function parseStockPath(pathname) {
  const m = String(pathname || "").match(/^\/stock\/([A-Za-z0-9._-]+)\/?$/i);
  return m ? decodeURIComponent(m[1]).toUpperCase() : null;
}

function formatComputedAt(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d)) return null;
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

// Combines the several per-domain API responses (signals, regime,
// backtest, news) into the single `result` shape the tab components
// expect — a stand-in for what used to be one in-browser
// computeWithData() call. Each piece is genuinely a separate backend
// concern now (see backend/src/api/*.js); this is just view assembly,
// not computation.
function composeResult({ backtest, signals, regime, regimeHistory, sentiment, stocks }) {
  const lastPriceByTicker = Object.fromEntries(stocks.stocks.map(s => [s.ticker, s.price]));
  return {
    id: backtest.id,
    computedAt: backtest.computedAt,
    params: backtest.params,
    m: backtest.metrics,
    factorWeights: backtest.factorWeights ?? null,
    combinedScale: backtest.combinedScale ?? null,
    scaleParts: backtest.scaleParts ?? null,
    trendGateState: backtest.trendGateState ?? null,
    benchmarkLabel: backtest.benchmarkLabel ?? "Equal-Weight",
    yearlyBreakdown: backtest.yearlyBreakdown ?? [],
    splitHalfMetrics: backtest.splitHalfMetrics ?? [],
    curve: backtest.curve,
    periods: backtest.periods,
    periodTotals: backtest.periodTotals,
    cgtShortTermRate: backtest.cgtShortTermRate,
    lastRegime: backtest.lastRegime,
    tickers: regime.tickers,
    corr: regime.corr,
    homoData: regime.homoData,
    terrain: regime.terrain,
    regimeSeries: regimeHistory.regimeSeries,
    market: regimeHistory.market ?? null,
    asOfDate: regimeHistory.asOfDate ?? null,
    signalData: signals.signalData,
    prevSignals: signals.prevSignals,
    newsSentiment: sentiment,
    sectorNames: stocks.sectorNames,
    lastPriceByTicker,
    updateFailed: stocks.updateFailed ?? false,
  };
}

async function fetchComposedResult() {
  const backtest = await backtestsApi.getCurrent();
  const [signals, regime, regimeHistory, sentiment, stocks] = await Promise.all([
    signalsApi.getSignals(), regimeApi.getRegime(), regimeApi.getHistory(),
    newsApi.getSentiment(), stocksApi.getStocks(),
  ]);
  return composeResult({ backtest, signals, regime, regimeHistory, sentiment, stocks });
}

export default function App() {
  const [status, setStatus] = useState({ phase: "Connecting", pct: 10 });
  const [result, setResult] = useState(null);
  const [fatalError, setFatalError] = useState(null);
  const [tab, setTab] = useState("today");
  const [activeStock, setActiveStock] = useState(() => parseStockPath(window.location.pathname));
  const [portfolioSub, setPortfolioSub] = useState(null);
  const [tabRevealed, setTabRevealed] = useState(false);
  const [params, setParams] = useState(DEFAULT_PARAMS);
  const [running, setRunning] = useState(false);
  const [dataWarning, setDataWarning] = useState(null);
  const [newsData, setNewsData] = useState([]);
  const [portfolioCount, setPortfolioCount] = useState(0);
  const [portfolioVersion, setPortfolioVersion] = useState(0);
  const [account, setAccount] = useState({ google: null, user: null });

  useEffect(() => {
    const onPopState = () => setActiveStock(parseStockPath(window.location.pathname));
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    setTabRevealed(false);
    const id = requestAnimationFrame(() => requestAnimationFrame(() => setTabRevealed(true)));
    return () => cancelAnimationFrame(id);
  }, [tab, activeStock]);

  useEffect(() => { if (result) saveLastVisit(result); }, [result]);

  const openStock = useCallback((ticker) => {
    const t = String(ticker || "").trim().toUpperCase();
    if (!t) return;
    setActiveStock(t);
    const nextUrl = `/stock/${encodeURIComponent(t)}`;
    if (window.location.pathname !== nextUrl) {
      window.history.pushState({ stock: t }, "", nextUrl);
    }
    window.scrollTo(0, 0);
  }, []);

  const closeStock = useCallback(() => {
    // Opened from inside the app: step back, so the browser's Back button does
    // not return here. Opened from a link: there is nothing to step back to.
    if (window.history.state?.stock) {
      window.history.back();
      return;
    }
    setActiveStock(null);
    if (parseStockPath(window.location.pathname)) window.history.replaceState({}, "", "/");
    window.scrollTo(0, 0);
  }, []);

  const goTo = useCallback((id, sub = null) => {
    setActiveStock(null);
    if (parseStockPath(window.location.pathname)) window.history.pushState({}, "", "/");
    setPortfolioSub(sub);
    setTab(id);
    window.scrollTo(0, 0);
  }, []);

  const runPipeline = useCallback(async (p) => {
    setRunning(true);
    try {
      await backtestsApi.run(p);
      const composed = await fetchComposedResult();
      setResult(composed);
      setParams(composed.params || p);
      setDataWarning(null);
    } catch (err) {
      setDataWarning(`Backtest run failed: ${err.message}`);
    } finally {
      setRunning(false);
    }
  }, []);

  useEffect(() => { accountApi.get().then(setAccount).catch(() => {}); }, []);

  useEffect(() => {
    async function boot() {
      try {
        setStatus({ phase: "Loading prices", pct: 20 });
        let stocksOk = false;
        try {
          await stocksApi.getStocks();
          stocksOk = true;
        } catch (err) {
          if (err.code === "NO_DATA") {
            setStatus({ phase: "Downloading prices for the first time", pct: 30 });
            await stocksApi.refresh();
            await stocksApi.getStocks();
            stocksOk = true;
          } else {
            throw err;
          }
        }
        if (!stocksOk) throw new Error("Could not load stock data.");

        setStatus({ phase: "Reading the news", pct: 45 });
        const news = await newsApi.getNews().catch(() => ({ items: [] }));
        setNewsData(news.items || []);

        // Reuse the server's cached pipeline run if already computed so opening
        // or refreshing a tab doesn't recompute globally and thrash prevSignals.
        setStatus({ phase: "Ranking the stocks", pct: 70 });
        let composed;
        try {
          composed = await fetchComposedResult();
        } catch (err) {
          if (err.code === "NO_PIPELINE_RESULT") {
            setStatus({ phase: "Running the model, which can take a while", pct: 80 });
            await backtestsApi.run(DEFAULT_PARAMS);
            composed = await fetchComposedResult();
          } else {
            throw err;
          }
        }
        setResult(composed);
        if (composed.params) setParams(composed.params);

        const holdings = await portfolioApi.getHoldings().catch(() => null);
        if (holdings) setPortfolioCount(holdings.count);
      } catch (err) {
        console.error("Boot failed:", err);
        setFatalError(
          err.message?.includes("fetch")
            ? "Could not reach the backend API. Make sure it's running (see backend/README) and VITE_API_BASE in frontend/.env points at it."
            : err.message || "Something went wrong loading the app."
        );
      }
    }
    boot();
  }, []);

  // New filings change the signals, the picks and the policy limit.
  const handleFilingsRefreshed = useCallback(async () => {
    setResult(await fetchComposedResult());
  }, []);

  const handlePortfolioUploaded = useCallback(async () => {
    setPortfolioVersion(v => v + 1);
    const holdings = await portfolioApi.getHoldings().catch(() => null);
    if (holdings) setPortfolioCount(holdings.count);
    accountApi.get().then(setAccount).catch(() => {});
  }, []);

  // Someone logged in, logged out or deleted their holdings: nothing that
  // belonged to the previous state may stay on the screen.
  const handleAccountChanged = useCallback(async next => {
    setAccount(next);
    setPortfolioCount(next.user?.holdings ?? 0);
    setPortfolioVersion(v => v + 1);
    const composed = await fetchComposedResult().catch(() => null);
    if (composed) { setResult(composed); setParams(composed.params); }
  }, []);
  const handleLoggedIn = useCallback(async next => {
    goTo("portfolio"); // first, so the account page doesn't flash by
    await handleAccountChanged(next);
  }, [handleAccountChanged, goTo]);

  if (fatalError) {
    return (<div style={{ minHeight: "100vh", background: K.bg, display: "flex", alignItems: "center", justifyContent: "center", padding: SP.xl }}>
      <div style={{ maxWidth: 460, textAlign: "center" }}>
        <div style={{ fontSize: 16, fontWeight: 600, color: K.text, marginBottom: SP.md }}>Unable to load NEPSEQuant</div>
        <div style={{ fontSize: 14, color: K.negative, marginBottom: SP.md, lineHeight: 1.6 }}>{fatalError}</div>
        <div style={{ fontSize: 14, color: K.textSecondary, lineHeight: 1.7, marginBottom: SP.xl }}>
          This build talks to a separate backend over HTTP — start it with <code style={{ fontFamily: K.fontMono, fontSize: 13, background: K.surfaceElevated, border: `1px solid ${K.border}`, borderRadius: RADIUS.sm, padding: "2px 7px", color: K.text }}>cd backend && npm start</code>.
        </div>
        <button onClick={() => window.location.reload()} className="btn btn-primary">Reload</button>
      </div>
    </div>);
  }

  if (!result) return <Loading phase={status.phase} pct={status.pct} tabs={TABS} />;

  const accountTab = account.google || account.user ? { id: "account", navLabel: account.user ? "Account" : "Log in" } : null;

  const oldPrices = oldPricesNotice(result);
  return (<div className="app-shell" style={{ minHeight: "100vh", background: K.bg, fontFamily: K.fontUI, color: K.text }}>
    <header className="topbar">
      <button type="button" className="topbar-brand" onClick={() => goTo("today")} style={{ background: "none", border: "none", color: "inherit", cursor: "pointer", padding: 0 }}>
        NEPSEQuant
      </button>
      <nav className="topbar-nav" aria-label="Main">
        {TABS.map(t => <NavItem key={t.id} label={t.navLabel} active={!activeStock && t.id === tab} onClick={() => goTo(t.id)} />)}
      </nav>
      <PhoneMenu tabs={accountTab ? [...TABS, accountTab] : TABS} current={activeStock ? null : tab} onPick={goTo} />
      {result.asOfDate && <span className="topbar-status">Prices from {shortDate(result.asOfDate)}</span>}
      {accountTab && <button type="button" className="topbar-account" aria-current={!activeStock && tab === "account" ? "page" : undefined} onClick={() => goTo("account")}>{accountTab.navLabel}</button>}
    </header>

    <main className="workspace">
      {oldPrices && <p role="status" style={{ margin: `0 0 ${SP.lg}px`, fontSize: 14, color: K.negative }}>{oldPrices}</p>}
      {dataWarning && (
        <div style={{ marginBottom: SP.lg, padding: `${SP.sm + 2}px ${SP.lg}px`, background: `${K.negative}1A`, border: `1px solid ${K.negative}4D`, borderRadius: RADIUS.md, fontSize: 14, color: K.negative, display: "flex", justifyContent: "space-between", alignItems: "center", gap: SP.md }}>
          <span>{dataWarning}</span>
          <button onClick={() => setDataWarning(null)} style={{ background: "none", border: "none", color: K.negative, cursor: "pointer", fontSize: 16, lineHeight: 1, flexShrink: 0 }}>✕</button>
        </div>
      )}

      <div key={activeStock || tab} className={`reveal${tabRevealed ? " in-view" : ""}`}>
        <PageError>
        {activeStock ? (
          <StockTearsheet ticker={activeStock} onBack={closeStock} onSelectTicker={openStock} />
        ) : (
          <>
            {tab === "today" && <Today result={result} portfolioCount={portfolioCount} refreshKey={portfolioVersion} goTo={goTo} onSelectTicker={openStock} />}
            {tab === "backtest" && <BacktestPage result={result} params={params} setParams={setParams} onRun={runPipeline} running={running} lastRun={formatComputedAt(result.computedAt)} />}
            {tab === "signals" && <Signals result={result} onSelectTicker={openStock} />}
            {tab === "regime" && <Regime result={result} onSelectTicker={openStock} onFilingsRefreshed={handleFilingsRefreshed} />}
            {tab === "portfolio" && <PortfolioPage initialSub={portfolioSub} result={result} userPortfolioCount={portfolioCount} refreshKey={portfolioVersion} onUploaded={handlePortfolioUploaded} onSelectTicker={openStock} onLogIn={account.google && !account.user ? () => goTo("account") : null} />}
            {tab === "account" && <AccountPage account={account} onLoggedIn={handleLoggedIn} onChange={handleAccountChanged} points={result.terrain?.points} />}
            {tab === "ipo" && <IPOTab />}
            {tab === "analyst" && <AIAnalysis result={result} newsData={newsData} />}
          </>
        )}
        </PageError>
      </div>
    </main>
  </div>);
}
