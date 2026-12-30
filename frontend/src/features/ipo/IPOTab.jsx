import { useState, useEffect, useCallback } from "react";
import { PageHeader } from "../../components/layout/PageHeader.jsx";
import { More } from "../../components/common/More.jsx";
import { shortDate, safeUrl } from "../../lib/format.js";
import { parseIssueDate, parseIssueRange } from "../../lib/issueDates.js";
import { normalizeStatus, stripHtml } from "./constants.js";
import iposApi from "../../lib/api/ipos.js";

const DAY = 86400000;
const NUMBERS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"];
const count = (n, noun) => `${NUMBERS[n] ?? n} ${noun}${n === 1 ? "" : "s"}`;
const on = d => shortDate(d.toISOString());

// Unit counts arrive as "7260000", "7,260,000" or "7,29,000.00".
function parseUnits(raw) {
  const n = Number(String(raw ?? "").replace(/,/g, ""));
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

// Some issues are not for the general public, which changes who can apply.
function audience(text) {
  if (/working abroad|foreign employment/i.test(text)) return "Only for Nepalis working abroad.";
  if (/local resident/i.test(text)) return "Only for local residents.";
  return "";
}

const shortName = name => {
  const words = name.split(" ");
  return /\.|^.{1,3}$/.test(words[0]) ? words.slice(0, 3).join(" ") : words[0];
};

function read(ipo, today) {
  const dates = {
    open: parseIssueDate(stripHtml(ipo.open_date || ipo.openDate)),
    close: parseIssueDate(stripHtml(ipo.close_date || ipo.closeDate)),
  };
  const { open, close } = (dates.open && dates.close ? null : parseIssueRange(ipo.description)) || dates;
  const status = normalizeStatus(ipo.status);
  const name = ipo.company || ipo.symbol || "Unnamed issue";
  const phase = close && +close < today ? "past" : open && +open > today ? "next" : open && close ? "open"
    : status === "closed" || status === "allotment" ? "past" : status === "open" ? "open" : "undated";
  return { ...ipo, name, short: shortName(name), open, close, phase, units: parseUnits(ipo.units ?? ipo.publicShares), who: audience(ipo.description || "") };
}

// Today, the opening day and the closing day on one line. The two ends are to
// scale, and the point between them is held away from both so its label fits.
function Countdown({ issue, today }) {
  const start = Math.min(today, +issue.open), span = +issue.close - start || DAY;
  const place = t => Math.max(30, Math.min(66, ((t - start) / span) * 100));
  const live = +issue.open <= today;
  const middle = live ? place(today) : place(+issue.open);
  const atEnd = today === +issue.close, atStart = today === +issue.open;
  const points = live
    ? [...(atStart ? [] : [{ x: 0, label: `Opened ${on(issue.open)}` }]), ...(atEnd ? [] : [{ x: atStart ? 0 : middle, label: "Today", now: true }]), { x: 100, label: atEnd ? "Closes today" : `Closes ${on(issue.close)}`, now: atEnd }]
    : [{ x: 0, label: "Today", now: true }, { x: middle, label: `Opens ${on(issue.open)}` }, { x: 100, label: `Closes ${on(issue.close)}` }];
  return (
    <div className="countdown" role="img" aria-label={points.map(p => p.label).join(", ")}>
      <span className="countdown-open" style={{ left: `${live ? 0 : middle}%` }} />
      {points.map(p => (
        <span key={p.label} className={`countdown-point${p.now ? " now" : ""}`} style={{ left: `${p.x}%` }}>
          <i /><span className={p.x === 0 ? "first" : p.x === 100 ? "last" : ""}>{p.label}</span>
        </span>
      ))}
    </div>
  );
}

const PARTS = [["sectorScore", 40, "for how strong its sector is"], ["regScore", 30, "for the market regime"], ["statScore", 20, "for being open or coming soon"], ["typeScore", 10, "for the type of issue"]];

// One issue on one line. Opening it shows the rest, leaving out what the
// notice did not say.
function Issue({ issue }) {
  const { score, open, close, units, who } = issue;
  const when = open && close ? (issue.phase === "past" ? `Closed ${on(close)}.` : `${on(open)} to ${on(close)}.`) : issue.phase === "past" ? "Closed." : issue.phase === "open" ? "Open now." : "No date yet.";
  const price = stripHtml(issue.issuePrice || issue.issue_price || issue.price), manager = issue.issue_manager || issue.issueManager;
  const url = safeUrl(issue.url);
  return (
    <details className="issue">
      <summary className="calm-row">
        <span className="calm-name">{issue.name}</span>
        <span className="calm-text">{[when, units && `${units.toLocaleString("en-US")} shares.`, who].filter(Boolean).join(" ")}</span>
        <span className="mono calm-end">{score.total}</span>
      </summary>
      <p>
        {price && `Rs. ${price} a share. `}{manager && `Managed by ${manager}. `}
        It scores {score.total} of 100: {PARTS.map(([k, max, what]) => `${score[k]} of ${max} ${what}`).join(", ")}.
        {url && <> <a className="link" href={url} target="_blank" rel="noopener noreferrer">Read the notice</a></>}
      </p>
    </details>
  );
}

// Which share issue comes next. The list and the scores come from GET /api/ipos.
function IPOTab() {
  const [ipos, setIpos] = useState([]);
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      const [{ items }, st] = await Promise.all([iposApi.getIpos(), iposApi.getStatus()]);
      setIpos(items); setStatus(st); setFailed(false);
    } catch { setFailed(true); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  async function refresh() {
    setRefreshing(true);
    try { await iposApi.scrape(); } catch { await iposApi.refresh().catch(() => {}); }
    await load();
    setRefreshing(false);
  }

  const now = new Date(), today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const issues = ipos.map(i => read(i, today));
  const soonest = (a, b) => (a.phase === "open" ? 0 : 1) - (b.phase === "open" ? 0 : 1) || (a.open ?? Infinity) - (b.open ?? Infinity) || a.close - b.close;
  const dated = issues.filter(i => i.open && i.close && (i.phase === "open" || i.phase === "next")).sort(soonest);
  // An issue anyone can apply for leads. A restricted one only leads when it is alone.
  const lead = dated.find(i => !i.who) || dated[0];
  const current = [...dated, ...issues.filter(i => !dated.includes(i) && i.phase !== "past")];
  const past = issues.filter(i => i.phase === "past" && (!i.close || today - i.close < 365 * DAY)).sort((a, b) => (b.close ?? 0) - (a.close ?? 0));

  let title = loading ? "Looking for issues." : failed ? "The list didn't load." : "No issue has a date yet.", subtitle = null;
  if (lead?.phase === "next") {
    const days = Math.round((lead.open - today) / DAY);
    title = days === 1 ? `${lead.short} opens tomorrow.` : `${count(days, "day")} until ${lead.short} opens.`;
    subtitle = `${lead.name}. You can apply until ${on(lead.close)}.`;
  } else if (lead) {
    const days = Math.round((lead.close - today) / DAY);
    title = days === 0 ? `${lead.short} closes today.` : `${count(days, "day")} left for ${lead.short}.`;
    subtitle = `${lead.name} is open until ${on(lead.close)}.`;
  }
  if (lead?.who) subtitle += ` ${lead.who}`;

  return (
    <div>
      <PageHeader title={title} subtitle={subtitle} />
      {lead && <Countdown issue={lead} today={today} />}
      <section className="calm-section issues">
        {current.length > 0 && <h2 className="calm-title">Issues</h2>}
        {current.map((i, k) => <Issue key={`${i.url || i.name}-${k}`} issue={i} />)}
        {!loading && !failed && current.length === 0 && <p className="note">Nothing is open or coming up.</p>}
        <p className="calm-foot">
          <span>A score says how good the timing is, not how good the company is. Read the prospectus.</span>
          <button type="button" className="link" onClick={refresh} disabled={refreshing || loading}>{refreshing ? "Refreshing…" : "Refresh the list"}</button>
          {status && <span>{status.exists ? (status.scrapeTime ? `Updated ${shortDate(new Date(status.scrapeTime).toISOString(), true)}` : "") : "This is example data."}</span>}
        </p>
      </section>
      {past.length > 0 && <><div className="calm-section" /><More title="Closed issues">{past.map((i, k) => <Issue key={`${i.url || i.name}-${k}`} issue={i} />)}</More></>}
    </div>
  );
}

export { IPOTab };
