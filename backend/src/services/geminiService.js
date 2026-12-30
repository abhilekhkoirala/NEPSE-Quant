// Gemini proxy + system-context assembly for the AI Analyst tab. The
// browser used to build this same systemCtx string itself (reading
// result.m / result.tickers / regimeSeries / newsData directly) and send
// it alongside the API key's own /api/gemini call. Per the architecture
// principle in the brief — "the AI should receive structured application
// context from the backend rather than independently fetching sensitive
// data" — that assembly now happens here, from the server's own cached
// pipeline result and news feed; the frontend only sends the chat
// history. The API key never leaves the server either way (that part was
// already correct in the original server.js).
import { getCurrent } from "./pipelineService.js";
import { loadNews } from "./newsService.js";

const GEMINI_MODEL = "gemini-3.6-flash";

function buildSystemContext(result = getCurrent()) {
  if (!result) {
    return "You are a NEPSE quantitative analyst for the NEPSEQuant engine. No backtest has been run yet in this session, so no quantitative metrics are available — let the user know a run is needed first.";
  }
  const last = result.regimeSeries[result.regimeSeries.length - 1] || {};
  const news = loadNews();
  const recentNews = (news.items || []).slice(0, 50);

  const fmtFund = d => {
    const f = d.fundamentals;
    if (!f) return "";
    const parts = [];
    if (f.pe != null) parts.push(`P/E=${f.pe.toFixed(1)}`);
    if (f.roe != null) parts.push(`ROE=${f.roe.toFixed(1)}%`);
    return parts.length ? `, ${parts.join(", ")}` : "";
  };

  const topSignals = (result.signalData || []).slice(0, 15)
    .map(d => `${d.ticker} (${d.sector}): sig=${d.signal.toFixed(3)}, wt=${(d.weight * 100).toFixed(1)}%${fmtFund(d)}`);
  const bottomSignals = (result.signalData || []).slice(-10).reverse()
    .map(d => `${d.ticker} (${d.sector}): sig=${d.signal.toFixed(3)}${fmtFund(d)}`);

  // Also include signals for any tickers explicitly mentioned in recent headlines
  const newsMentioned = new Set();
  for (const n of recentNews) {
    for (const t of (n.tickers_mentioned || [])) newsMentioned.add(t);
  }
  const sigByTicker = new Map((result.signalData || []).map(d => [d.ticker, d]));
  const mentionedLines = [...newsMentioned]
    .map(t => sigByTicker.get(t))
    .filter(Boolean)
    .slice(0, 25)
    .map(d => `${d.ticker} (${d.sector}): sig=${d.signal.toFixed(3)}, wt=${(d.weight * 100).toFixed(1)}%${fmtFund(d)}`);

  const fw = result.factorWeights;
  const fwLine = fw && fw.lowVol != null
    ? `Adaptive Factor Weights (trailing OOS IC): Low-Vol ${(fw.lowVol * 100).toFixed(0)}% · Near-52w-High ${(fw.near52w * 100).toFixed(0)}% · Sector Mom ${(fw.sectorMom * 100).toFixed(0)}% · Topo ${(fw.topo * 100).toFixed(0)}%`
    : "Multi-Factor Ensemble Signal: Active";

  const tg = result.trendGateState;
  const tgLine = tg
    ? `Dual-Momentum Trend Gate (${result.benchmarkLabel || "NEPSE"} vs SMA${tg.maLen}): ${tg.currentState.toUpperCase()} (${tg.pctVsMA >= 0 ? "+" : ""}${tg.pctVsMA}% vs MA, scale=${(tg.currentScale * 100).toFixed(0)}%, ${tg.switches} historical switches)`
    : null;

  const nrb = result.nrbMacro;
  const nrbLine = nrb && nrb.extractor !== "none"
    ? `NRB Monetary Policy / Macro (${nrb.extractor}): ${nrb.stance.toUpperCase()} (scale=${(nrb.scale * 100).toFixed(0)}%, margin=${nrb.marginStance}) — ${nrb.summary}`
    : null;

  const catalystLines = (result.signalData || [])
    .filter(d => d.catalyst && (d.catalyst.types?.length > 0))
    .slice(0, 12)
    .map(d => `${d.ticker}: [${d.catalyst.types.join(",")}] score=${d.catalyst.score >= 0 ? "+" : ""}${d.catalyst.score}${d.catalyst.lockinWarning ? " ⚠LOCK-IN" : ""} — ${d.catalyst.summary.slice(0, 110)}`);

  const yrLines = (result.yearlyBreakdown || []).length > 0
    ? `Year-by-Year (Strategy vs ${result.benchmarkLabel || "Benchmark"}): ` +
      result.yearlyBreakdown.map(y => `${y.year}: ${y.stratRet >= 0 ? "+" : ""}${y.stratRet}% vs ${y.benRet >= 0 ? "+" : ""}${y.benRet}%`).join(" | ")
    : null;

  const newsCtxLines = recentNews.map(n => {
    const tkr = n.tickers_mentioned?.length ? ` [${n.tickers_mentioned.join(",")}]` : "";
    const sent = n.sentiment_hint ? ` (${n.sentiment_hint})` : "";
    return `• ${n.date ? n.date + " — " : ""}${n.title}${tkr}${sent}`;
  });
  const newsCtxBlock = newsCtxLines.length > 0
    ? `\n\nRecent NEPSE Market News (${newsCtxLines.length} items, newest first):\n${newsCtxLines.join("\n")}\n\nUse the above headlines as qualitative context when answering. Cross-reference tickers mentioned in headlines with the quantitative signals listed above. Note that sentiment_hint is keyword-based only — apply proper analytical judgement.`
    : "\n\n(No live news data loaded — analysis is based on price/quantitative data only.)";

  return [
    "You are a NEPSE quantitative analyst for the NEPSEQuant engine.",
    "",
    "Quantitative Metrics (Net of Transaction Costs):",
    `- Total Return: ${result.m.totRet}% | Annualised: ${result.m.annRet}% | ${result.benchmarkLabel || "Benchmark"}: ${result.m.benRet}%`,
    `- Sharpe Ratio: ${result.m.sharpe} | Max Drawdown: ${result.m.maxDD}% | Ann. Vol: ${result.m.annVol}% | Hit Rate: ${result.m.hitRate}%`,
    `- Current Market Regime: ${last.regime?.toUpperCase() || "CALM"} (avgCorr=${last.avgCorr != null ? last.avgCorr.toFixed(2) : "N/A"}, vol=${last.realisedVol != null ? (last.realisedVol * 100).toFixed(1) + "%" : "N/A"})`,
    tgLine ? `- ${tgLine}` : "",
    nrbLine ? `- ${nrbLine}` : "",
    `- Combined Risk/Trend/Macro/News Exposure Scale: ${result.combinedScale != null ? (result.combinedScale * 100).toFixed(0) + "%" : "N/A"} | News Filter: ${result.newsSentiment?.label || "neutral"}`,
    `- ${fwLine}`,
    yrLines ? `- ${yrLines}` : "",
    `- Universe: ${result.tickers.length} liquid ordinary NEPSE equities (Top-${result.params?.topN || 18} concentrated portfolio)`,
    "",
    `Top 15 Quant Signals (with live P/E, ROE & Filing Catalysts where available):\n${topSignals.join("\n")}`,
    "",
    `Bottom 10 Quant Signals:\n${bottomSignals.join("\n")}`,
    catalystLines.length > 0 ? `\nActive NEPSE Corporate Filings & Catalysts:\n${catalystLines.join("\n")}` : "",
    mentionedLines.length > 0 ? `\nQuant Signals for News-Mentioned Tickers:\n${mentionedLines.join("\n")}` : "",
    newsCtxBlock,
  ].filter(Boolean).join("\n");
}

async function ask(history, params = null) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    const err = new Error("GEMINI_API_KEY not set in server environment");
    err.code = "NO_API_KEY";
    throw err;
  }
  const systemCtx = buildSystemContext(getCurrent(params));
  const contents = history.map(m => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: String(m.content) }],
  }));
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        contents,
        systemInstruction: { parts: [{ text: systemCtx }] },
        generationConfig: { maxOutputTokens: 1000, temperature: 0.2 },
      }),
      signal: controller.signal,
    });
  } catch (e) {
    const err = new Error(e.name === "AbortError" ? "AI provider request timed out." : e.message);
    err.code = "GEMINI_ERROR";
    throw err;
  } finally {
    clearTimeout(timer);
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    const err = new Error(`AI provider returned non-JSON response (HTTP ${response.status}).`);
    err.code = "GEMINI_ERROR";
    throw err;
  }

  if (!response.ok || data?.error) {
    const err = new Error(data?.error?.message || `AI provider error (HTTP ${response.status}).`);
    err.code = "GEMINI_ERROR";
    throw err;
  }

  const parts = data?.candidates?.[0]?.content?.parts;
  const text = Array.isArray(parts) ? parts.map(p => p?.text || "").join("").trim() : "";
  if (!text) {
    const reason = data?.candidates?.[0]?.finishReason || "EMPTY_RESPONSE";
    const err = new Error(`AI provider returned no text (${reason}).`);
    err.code = "GEMINI_ERROR";
    throw err;
  }
  return text;
}

export { ask, buildSystemContext };
