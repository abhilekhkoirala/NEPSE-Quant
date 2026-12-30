import { useMemo, useState } from "react";
import { shortDate, safeUrl } from "../../lib/format.js";

// Price lookups and listing pages turn up in the feed as news.
const LISTING = /dividend history|share price|^nepse today|top companies|(highest|high) dividend|market capitalization|evening economic brief/i;
const MAX = 60, FIRST = 7;

// Feeds often end a title with the name of the site.
const plain = n => String(n.title).replace(/\s+[-|]\s+[^-|]+$/, m => (n.source && m.toLowerCase().includes(n.source.toLowerCase()) ? "" : m)).trim();

function dayName(iso) {
  const day = 86400000, now = new Date();
  const ago = Math.round((Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - Date.parse(`${iso}T00:00:00Z`)) / day);
  return ago === 0 ? "Today" : ago === 1 ? "Yesterday" : shortDate(iso, ago > 300);
}

// The latest stories, one line each, under the day they came out.
function NewsByDay({ items }) {
  const [all, setAll] = useState(false);
  const stories = useMemo(() => {
    const seen = new Set();
    return items.filter(n => n.title && n.date && !LISTING.test(n.title))
      .map(n => ({ title: plain(n), source: n.source, date: n.date.slice(0, 10), url: safeUrl(n.url) }))
      .filter(n => !seen.has(n.title.toLowerCase()) && seen.add(n.title.toLowerCase()))
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)).slice(0, MAX);
  }, [items]);
  const days = {};
  (all ? stories : stories.slice(0, FIRST)).forEach(n => (days[n.date] ||= []).push(n));

  return (
    <section className="calm-section">
      <h2 className="calm-title">In the news</h2>
      {stories.length === 0 && <p className="note">No recent news has been collected yet.</p>}
      {Object.entries(days).map(([date, list]) => (
        <div key={date} className="news-day">
          <h3>{dayName(date)}</h3>
          <div>{list.map(n => {
            const body = <><span className="news-title">{n.title}</span><span className="calm-text">{n.source}</span></>;
            return n.url ? <a key={n.title} className="news-row" href={n.url} target="_blank" rel="noopener noreferrer">{body}</a> : <div key={n.title} className="news-row">{body}</div>;
          })}</div>
        </div>
      ))}
      {stories.length > FIRST && <p className="calm-foot"><button type="button" className="link" onClick={() => setAll(a => !a)}>{all ? "Show fewer" : `Show ${stories.length - FIRST} more`}</button></p>}
    </section>
  );
}

export { NewsByDay };
