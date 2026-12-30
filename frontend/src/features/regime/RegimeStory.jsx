import { useMemo, useState } from "react";
import { REGIME_LABELS } from "../../components/common/theme.js";
import { Line } from "../../components/common/Lines.jsx";
import { monthOfYear, shortDate } from "../../lib/format.js";

const LEVEL = { calm: 0, fragmented: 1, stress: 2, crisis: 3 };
const MONTH = 2629800000;
const name = r => (REGIME_LABELS[r] || r).toLowerCase();
const state = r => (r === "stress" || r === "crisis" ? `in ${name(r)}` : name(r));
const ms = iso => Date.parse(`${iso}T00:00:00Z`);

function lasted(p) {
  const months = Math.max(1, Math.round((ms(p.end) - ms(p.start)) / MONTH));
  return months >= 24 ? `${Math.round(months / 12)} years` : months === 1 ? "a month" : `${months} months`;
}

// Unbroken runs of one regime, oldest first.
function toPeriods({ regimeSeries, market, asOfDate }) {
  const out = [];
  for (const { regime, date } of regimeSeries) {
    if (!date) continue;
    const last = out[out.length - 1];
    if (last?.regime === regime) last.end = date;
    else { if (last) last.end = date; out.push({ regime, start: date, end: date }); }
  }
  const now = out[out.length - 1];
  if (now) {
    // The first day the regime was in force, as in the headline on Today.
    if (out.length > 1 && market?.currentRegimeSince) now.start = out[out.length - 2].end = market.currentRegimeSince;
    if (asOfDate && asOfDate > now.end) now.end = asOfDate;
  }
  return out;
}

// How the market came to be calm or in stress: a few sentences, the same thing
// as a line that steps up and down, and every date behind a link.
function RegimeStory({ result }) {
  const [dates, setDates] = useState(false);
  const periods = useMemo(() => toPeriods(result), [result]);
  if (periods.length < 2) return <p className="calm-lead">{periods.length ? `The market has been ${state(periods[0].regime)} for the whole test, since ${monthOfYear(periods[0].start)}.` : "No history yet."}</p>;

  const newest = [...periods].reverse();
  const [now, before] = newest;
  const length = p => ms(p.end) - ms(p.start);
  const longest = periods.reduce((a, b) => (length(b) > length(a) ? b : a));
  const from = ms(periods[0].start), to = ms(now.end), x = iso => ((ms(iso) - from) / (to - from)) * 1000;
  const levels = [...new Set(periods.map(p => LEVEL[p.regime] ?? 1))].sort((a, b) => a - b);
  const y = r => 118 - (levels.indexOf(LEVEL[r] ?? 1) / Math.max(1, levels.length - 1)) * 96;
  const line = periods.map((p, i) => `${i ? "V" : `M${x(p.start).toFixed(1)} `}${y(p.regime).toFixed(1)}H${x(p.end).toFixed(1)}`).join("");
  const years = [];
  for (let k = new Date(from).getUTCFullYear() + 1; Date.UTC(k, 0, 1) < to; k++) years.push(k);
  const kinds = periods.filter((p, i) => periods.findIndex(q => q.regime === p.regime) === i);

  return (<>
    <p className="calm-lead">
      The market has been {state(now.regime)} since {shortDate(now.start, true)}. Before that came {lasted(before)} of {name(before.regime)}, from {monthOfYear(before.start)}.
      {longest !== now && longest !== before && ` Its longest run was ${lasted(longest)} of ${name(longest.regime)}, up to ${monthOfYear(longest.end)}.`}
      {longest === now && " That is its longest run so far."}
    </p>
    <figure className="steps">
      <div className="steps-plot">
        <svg role="img" aria-label="The market regime over time. The text above and the dates below say the same." viewBox="0 0 1000 140" preserveAspectRatio="none">
          <path d={line} fill="none" stroke="var(--text)" strokeWidth="1.8" vectorEffect="non-scaling-stroke" />
        </svg>
        {kinds.map(p => <span key={p.regime} className="steps-level" style={{ top: `${(y(p.regime) / 140) * 100}%` }}>{REGIME_LABELS[p.regime] || p.regime}</span>)}
      </div>
      <div className="steps-years">{years.map(k => <span key={k} style={{ left: `${((Date.UTC(k, 0, 1) - from) / (to - from)) * 100}%` }}>{k}</span>)}</div>
    </figure>
    <p className="calm-foot"><button type="button" className="link" aria-expanded={dates} onClick={() => setDates(d => !d)}>{dates ? "Hide the dates" : "See all the dates"}</button></p>
    {dates && newest.slice(0, -1).map((p, i) => (
      <Line wide key={p.start} name={shortDate(p.start, true)} text={`${REGIME_LABELS[newest[i + 1].regime]} to ${name(p.regime)}. ${i ? `It lasted ${lasted(p)}.` : "It has not changed since."}`} />
    ))}
  </>);
}

export { RegimeStory };
