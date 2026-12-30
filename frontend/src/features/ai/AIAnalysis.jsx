import { useState, useRef } from "react";
import { K, SP, RADIUS } from "../../components/common/theme.js";
import { PageHeader } from "../../components/layout/PageHeader.jsx";
import { Waves } from "../../components/charts/Waves.jsx";
import { NewsByDay } from "./NewsByDay.jsx";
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
const IDEAS = [
  "What should I watch this week?",
  "Which strong stocks have bad news?",
  "Summarise the bank news",
  "Is there policy news that affects NEPSE?",
];

function AIAnalysis({ result, newsData = [] }) {
  const [loading, setLoading] = useState(false), [error, setError] = useState(null), [query, setQuery] = useState(""), [history, setHistory] = useState([]);
  const bottomRef = useRef(null);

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

      <NewsByDay items={newsData} />
    </div>
  );
}

export { AIAnalysis };
