import { useState, useRef } from "react";
import { K, SP, RADIUS } from "../../components/common/theme.js";
import { SL } from "../../components/layout/Panel.jsx";
import { PageHeader } from "../../components/layout/PageHeader.jsx";
import { More } from "../../components/common/More.jsx";
import { Waves } from "../../components/charts/Waves.jsx";
import { shortDate } from "../../lib/format.js";
import { EmptyState } from "../../components/common/EmptyState.jsx";
import aiApi from "../../lib/api/ai.js";

// The system-context string (quant metrics + regime + news headlines) used
// to be assembled here in the browser and sent alongside the chat history
// to a /api/gemini proxy that only forwarded the Gemini key. Per the
// architecture brief's AI section — "the AI should receive structured
// application context from the backend rather than independently fetching
// sensitive data" — that assembly now happens server-side, from the
// backend's own cached pipeline result and news feed (see
// backend/src/services/geminiService.js). This component only ever sends
// { history }; the API key never touches the browser either way.
function safeHref(url) {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

const IDEAS = [
  "What should I watch this week?",
  "Which strong stocks have bad news?",
  "Summarise the bank news",
  "Is there policy news that affects NEPSE?",
];

// Price lookups and listing pages turn up in the feed as news. Keep them out of
// the three stories at the top; the full list still has them.
const LISTING = /dividend history|share price|^nepse today|top companies|highest dividend|market capitalization/i;
// Some feeds end the title with the name of the site.
const plainTitle = n => (n.source && n.title.endsWith(` - ${n.source}`) ? n.title.slice(0, -(n.source.length + 3)) : n.title);
function topStories(items) {
  const seen = new Set();
  return items.filter(n => {
    if (!n.title || LISTING.test(n.title) || seen.has(n.source)) return false;
    seen.add(n.source);
    return true;
  }).slice(0, 3);
}

function AIAnalysis({ result, newsData = [] }) {
  const [loading, setLoading] = useState(false), [error, setError] = useState(null), [query, setQuery] = useState(""), [history, setHistory] = useState([]);
  const bottomRef = useRef(null);
  const recentNews = newsData.slice(0, 50);
  const top = topStories(recentNews);

  async function ask(q) {
    if (!q.trim() || loading) return;
    const prevHistory = history;
    const msg = { role: "user", content: q.trim() }, nh = [...prevHistory, msg];
    setHistory(nh); setQuery(""); setLoading(true); setError(null);
    try {
      const reply = await aiApi.analyze(nh);
      setHistory([...nh, reply]);
    } catch (e) {
      // Restore prior history and input so failed calls don't leave consecutive user turns
      setHistory(prevHistory);
      setQuery(q);
      setError(e.message || "API error");
    } finally { setLoading(false); }
    setTimeout(() => bottomRef.current?.scrollIntoView({ behavior: "smooth" }), 80);
  }

  const sentColor = { positive: K.positive, negative: K.negative, neutral: K.textMuted };

  return (
    <div>
      <PageHeader title="Ask about the market." />
      <form className="ask" onSubmit={e => { e.preventDefault(); ask(query); }}>
        <input value={query} onChange={e => setQuery(e.target.value)} aria-label="Your question" placeholder={`Why is ${result.signalData[0]?.ticker ?? "NABIL"} ranked first?`} />
        <button type="submit" disabled={loading || !query.trim()} className="btn btn-primary btn-lg">Ask</button>
      </form>
      {history.length === 0 && !loading && !error && (
        <div className="ask-ideas">
          {IDEAS.map(s => <button key={s} type="button" className="link" onClick={() => ask(s)}>{s}</button>)}
        </div>
      )}
      {(history.length > 0 || loading || error) && (
        <div style={{ maxWidth: 820, paddingTop: 32 }} aria-live="polite">
          {history.map((m, i) => (
            <div key={i} style={{ marginBottom: SP.md, padding: `${SP.sm}px ${SP.md}px`, background: m.role === "user" ? K.surfaceElevated : "transparent", borderLeft: `2px solid ${m.role === "user" ? K.accent : K.textMuted}`, borderRadius: RADIUS.sm }}>
              <div style={{ fontSize: 13, color: m.role === "user" ? K.accent : K.textMuted, marginBottom: 5 }}>{m.role === "user" ? "You" : "Research note"}</div>
              <div style={{ fontSize: 14, color: K.text, lineHeight: 1.7, whiteSpace: "pre-wrap" }}>{m.content}</div>
            </div>
          ))}
          {loading && <div style={{ fontSize: 14, color: K.textSecondary }}>Analyzing market data and news…</div>}
          {error && <div style={{ fontSize: 13, color: K.negative }}>{error}</div>}
          <div ref={bottomRef} />
        </div>
      )}
      {history.length === 0 && <Waves />}

      {top.length > 0 && (<>
        <hr className="divider" />
        <SL>In the news</SL>
        <div className="three-up">
          {top.map((n, i) => {
            const href = safeHref(n.url);
            return (
              <div className="change" key={i}>
                <p style={{ fontSize: 17, color: K.text }}>{href ? <a href={href} target="_blank" rel="noopener noreferrer" className="link" style={{ color: K.text }}>{plainTitle(n)}</a> : plainTitle(n)}</p>
                <span style={{ fontSize: 14 }}>{n.source}{n.date ? `, ${shortDate(n.date)}` : ""}</span>
              </div>
            );
          })}
        </div>
      </>)}
      <More title={`All ${recentNews.length} news items`}>
        {recentNews.length === 0 ? (
          <div>
            <EmptyState
              title="No news loaded"
              description={<>Run <code style={{ fontFamily: K.fontMono, fontSize: 13, background: K.surfaceElevated, border: `1px solid ${K.border}`, borderRadius: RADIUS.sm, padding: "1px 6px", color: K.text }}>scrape_nepse.py</code> to populate <code style={{ fontFamily: K.fontMono, fontSize: 13, background: K.surfaceElevated, border: `1px solid ${K.border}`, borderRadius: RADIUS.sm, padding: "1px 6px", color: K.text }}>nepse_news.json</code>, then expose it via <code style={{ fontFamily: K.fontMono, fontSize: 13, background: K.surfaceElevated, border: `1px solid ${K.border}`, borderRadius: RADIUS.sm, padding: "1px 6px", color: K.text }}>/api/news</code></>}
            />
          </div>
        ) : (
          <div>
            {(() => {
              const pos = recentNews.filter(n => n.sentiment_hint === "positive").length;
              const neg = recentNews.filter(n => n.sentiment_hint === "negative").length;
              const neu = recentNews.filter(n => n.sentiment_hint === "neutral").length;
              const total = recentNews.length || 1;
              return (
                <div style={{ marginBottom: SP.md, padding: `${SP.sm}px ${SP.md}px`, background: K.surfaceElevated, borderRadius: RADIUS.sm, border: `1px solid ${K.border}` }}>
                  <div style={{ fontSize: 13, color: K.textMuted, marginBottom: SP.sm }}>News sentiment overview</div>
                  <div style={{ display: "flex", height: 6, borderRadius: 3, overflow: "hidden", gap: 1 }}>
                    <div style={{ width: `${pos / total * 100}%`, background: K.positive }} />
                    <div style={{ width: `${neg / total * 100}%`, background: K.negative }} />
                    <div style={{ width: `${neu / total * 100}%`, background: K.border }} />
                  </div>
                  <div style={{ display: "flex", gap: SP.sm + 2, marginTop: SP.xs, fontSize: 13 }}>
                    <span style={{ color: K.positive }}>{pos} positive</span>
                    <span style={{ color: K.negative }}>{neg} negative</span>
                    <span style={{ color: K.textMuted }}>{neu} neutral</span>
                  </div>
                </div>
              );
            })()}
            {recentNews.map((n, i) => {
              const href = safeHref(n.url);
              return (
                <div key={i} style={{ borderBottom: `1px solid ${K.border}`, paddingBottom: SP.sm, marginBottom: SP.sm }}>
                  <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
                    <span style={{ fontSize: 13, color: K.textMuted }}>{n.source}</span>
                    <span style={{ fontSize: 13, color: sentColor[n.sentiment_hint] || K.textMuted }}>
                      {n.sentiment_hint}
                    </span>
                  </div>
                  {href ? (
                    <a href={href} target="_blank" rel="noopener noreferrer" className="table-row"
                      style={{ fontSize: 14, color: K.text, lineHeight: 1.5, display: "block", textDecoration: "none", borderRadius: RADIUS.sm }}>
                      {n.title}
                    </a>
                  ) : (
                    <div style={{ fontSize: 14, color: K.text, lineHeight: 1.5 }}>{n.title}</div>
                  )}
                  {n.tickers_mentioned?.length > 0 && (
                    <div style={{ marginTop: 5, display: "flex", gap: 4, flexWrap: "wrap" }}>
                      {n.tickers_mentioned.map(t => (
                        <span key={t} style={{ fontSize: 13, padding: "2px 7px", background: K.accentSoft, color: K.accent, borderRadius: RADIUS.sm, border: `1px solid ${K.accentBorder}`, fontFamily: K.fontMono }}>{t}</span>
                      ))}
                    </div>
                  )}
                  {n.date && <div style={{ fontSize: 13, color: K.textMuted, marginTop: 4 }}>{n.date}</div>}
                </div>
              );
            })}
          </div>
        )}
      </More>
    </div>
  );
}

export { AIAnalysis };
