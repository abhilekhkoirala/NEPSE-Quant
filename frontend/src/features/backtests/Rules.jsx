import { useState } from "react";
import { Slider } from "../../components/forms/Slider.jsx";

const pct = v => `${+(v * 100).toFixed(2)}%`;
const days = v => `${v} days`;
const span = (from, to, step) => Array.from({ length: Math.round((to - from) / step) + 1 }, (_, i) => +(from + i * step).toFixed(4));

// A choice that sits inside the sentence. A value outside the list, such as one
// from an earlier run, is added so that it always shows what is really set.
function Pick({ label, value, options, format, onChange }) {
  const all = options.includes(value) ? options : [...options, value].sort((a, b) => a - b);
  return <select aria-label={label} value={value} onChange={e => onChange(+e.target.value)}>{all.map(v => <option key={v} value={v}>{format(v)}</option>)}</select>;
}

const REST = [
  ["bearFloor", "Shares kept when the index is weak", 0, 0.5, 0.05, pct],
  ["cashYield", "Interest earned on cash, a year", 0, 0.08, 0.005, pct],
  ["momBlend", "Weight on rising prices", 0, 0.6, 0.05, pct],
  ["win", "Days of history it looks at", 60, 300, 20, days],
  ["stressScale", "Shares kept in stress", 0.5, 1.2, 0.05, pct],
  ["crisisScale", "Shares kept in a crisis", 0.1, 1, 0.05, pct],
  ["ddFloor", "Total fall before it cuts back", 0.05, 0.4, 0.01, pct],
  ["targetVol", "Size of yearly swings it aims for", 0.1, 0.35, 0.01, pct],
];

// The six rules that matter most as one sentence, and the rest behind a link.
function Rules({ draft, setDraft, onRun, running }) {
  const [more, setMore] = useState(false);
  const up = k => v => setDraft(p => ({ ...p, [k]: v }));
  const kept = draft.bearFloor > 0 ? `Keep only ${pct(draft.bearFloor)} in shares` : "Go to cash";
  return (
    <div className="rules">
      <p>
        Hold <Pick label="How many stocks to hold" value={draft.topN} options={span(8, 40, 1)} format={v => `${v} stocks`} onChange={up("topN")} />, with
        at most <Pick label="Most money in one stock" value={draft.maxPos} options={span(0.08, 0.35, 0.01)} format={pct} onChange={up("maxPos")} /> in each,
        and trade every <Pick label="Days between trades" value={draft.emb} options={span(20, 80, 5)} format={days} onChange={up("emb")} />.
        Sell a stock after it falls <Pick label="Fall that sells a stock" value={draft.stopLoss} options={span(0.03, 0.3, 0.01)} format={pct} onChange={up("stopLoss")} />.
        {" "}{draft.trendMA > 0 ? `${kept} when the index is below its` : "Stay invested whatever the index does, with its average"}{" "}
        <Pick label="Index average that decides cash or shares" value={draft.trendMA} options={span(0, 200, 10)} format={v => (v ? `${v}-day` : "off")} onChange={up("trendMA")} />{draft.trendMA > 0 ? " average" : ""}.
        Each trade costs <Pick label="Cost of each trade" value={draft.txCost} options={span(0.001, 0.015, 0.0005)} format={pct} onChange={up("txCost")} />.
      </p>
      <button type="button" className="btn btn-primary btn-lg" onClick={onRun} disabled={running}>{running ? "Running…" : "Run the backtest"}</button>
      <p className="calm-foot"><button type="button" className="link" aria-expanded={more} onClick={() => setMore(m => !m)}>{more ? "Hide the other rules" : `${REST.length} more rules`}</button></p>
      {more && (
        <div className="columns" style={{ marginTop: 24, rowGap: 12 }}>
          {REST.map(([k, label, min, max, step, format]) => <Slider key={k} label={label} min={min} max={max} step={step} value={draft[k]} onChange={up(k)} format={format} />)}
        </div>
      )}
    </div>
  );
}

export { Rules };
