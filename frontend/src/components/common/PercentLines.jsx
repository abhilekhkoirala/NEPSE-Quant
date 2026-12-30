import { useState } from "react";

const OTHERS = "Others";
const rs = v => `Rs. ${Math.round(v).toLocaleString("en-US")}`;
const pct = v => (v < 0.005 ? "under 1%" : `${Math.round(v * 100)}%`);

// One thin line per percent, shared out so that they always add up to 100.
function shareOut(items, total) {
  const exact = items.map(d => (d.value / total) * 100);
  const lines = exact.map(Math.floor);
  const left = 100 - lines.reduce((a, b) => a + b, 0);
  exact.map((v, i) => [v - lines[i], i]).sort((a, b) => b[0] - a[0]).slice(0, left).forEach(([, i]) => { lines[i]++; });
  return lines;
}

// A sum of money as 100 thin lines, grouped by stock. Pointing at a group, or
// moving to it with Tab, puts that stock in the big figure above.
// items: [{ ticker, value, note }], largest first. `cash` closes the row.
function PercentLines({ items, total, caption, cash = 0, max = 9 }) {
  const [active, setActive] = useState(null);
  const shown = items.slice(0, max), rest = items.slice(max);
  const groups = [
    ...shown,
    ...(rest.length ? [{ ticker: OTHERS, value: rest.reduce((a, d) => a + d.value, 0), note: `${rest.length} smaller holdings` }] : []),
    ...(cash > 0 ? [{ ticker: "Cash", value: cash, note: "not in shares", hollow: true }] : []),
  ];
  const lines = shareOut(groups, total);
  const on = groups.find(g => g.ticker === active);
  return (
    <figure className="percent" onPointerLeave={() => setActive(null)}>
      <div className="percent-figure" aria-live="polite">{on ? `${on.ticker}, ${pct(on.value / total)}` : rs(total)}</div>
      <p className="calm-about">{on ? [rs(on.value), on.note].filter(Boolean).join(", ") : caption}</p>
      <div className="percent-row">
        {groups.map((g, i) => lines[i] > 0 && (
          <button key={g.ticker} type="button" className={`percent-group${g.hollow ? " hollow" : ""}`}
            style={{ flexGrow: lines[i], opacity: active && active !== g.ticker ? 0.35 : 1 }}
            aria-label={`${g.ticker}, ${pct(g.value / total)}, ${rs(g.value)}`}
            onPointerEnter={() => setActive(g.ticker)} onFocus={() => setActive(g.ticker)} onBlur={() => setActive(null)} onClick={() => setActive(g.ticker)}>
            <span className="percent-lines">{Array.from({ length: lines[i] }, (_, k) => <i key={k} />)}</span>
            <span className={`percent-name${lines[i] < 6 ? " narrow" : ""}`}>{g.ticker}</span>
          </button>
        ))}
      </div>
      <figcaption className="art-caption">Each line is 1% of the money.</figcaption>
    </figure>
  );
}

export { PercentLines, rs, pct };
