import { useEffect, useState } from "react";
import { K } from "../../components/common/theme.js";
import { PageHeader } from "../../components/layout/PageHeader.jsx";
import { SL } from "../../components/layout/Panel.jsx";
import { More } from "../../components/common/More.jsx";
import { GrowthChart } from "../../components/charts/GrowthChart.jsx";
import { monthOfYear } from "../../lib/format.js";
import { PRESETS, presetOf } from "./presets.js";
import { Params } from "./Params.jsx";
import { BacktestResults } from "./BacktestResults.jsx";
import { PaperTrackRecord } from "./PaperTrackRecord.jsx";
import { TaxCostBreakdown } from "./TaxCostBreakdown.jsx";

const signed = (v, d = 1) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(d)}%`;

// What the strategy would have done, in one sentence and one drawing, then the
// years and the live record. Settings and full statistics sit in drawers.
function BacktestPage({ result, params, setParams, onRun, running, lastRun }) {
  const [draft, setDraft] = useState(params);
  useEffect(() => { setDraft(params); }, [params]);
  const changed = Object.keys(draft).some(k => draft[k] !== params[k]);
  const run = () => { setParams(draft); onRun(draft); };

  const { m, curve } = result;
  const index = result.benchmarkLabel || "Benchmark";
  const money = pct => (100 + pct).toFixed(1);
  const start = curve?.[0]?.date;
  const yearly = result.yearlyBreakdown || [];

  return (
    <div>
      <PageHeader title={`Rs. 100 became Rs. ${money(m.totRet)}.`}
        subtitle={`${start ? `Since ${monthOfYear(start)}, a` : "A"}fter costs and tax. The ${index} would have made it Rs. ${money(m.benRet)}.`}
        right={<div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
          <div role="group" aria-label="How much risk" className="risk">
            {PRESETS.map(p => (
              <button key={p.id} type="button" aria-pressed={presetOf(draft) === p.id} disabled={running} onClick={() => setDraft(d => ({ ...d, ...p.params }))}>{p.label}</button>
            ))}
          </div>
          {(changed || running) && <button type="button" className="btn btn-primary btn-lg" disabled={running} onClick={run}>{running ? "Running…" : "Run backtest"}</button>}
        </div>} />

      <GrowthChart curve={curve} benchmarkLabel={index} />

      <hr className="divider" />
      <div className="columns">
        <section>
          <SL right={`Strategy, then ${index}`}>In short</SL>
          <div className="row"><span>Total return</span><span className="mono">{signed(m.totRet)} <span className="muted" style={{ marginLeft: 14 }}>{signed(m.benRet)}</span></span></div>
          <div className="row"><span>Return a year</span><span className="mono">{signed(m.annRet)}</span></div>
          <div className="row"><span>Worst fall</span><span className="mono">{signed(m.maxDD)}</span></div>
          <div className="row"><span>Swings in a year</span><span className="mono">{m.annVol.toFixed(1)}%</span></div>
          <p className="note" style={{ fontSize: 13 }}>Tested only on stocks still listed today, which makes past results look better than they were.{lastRun ? ` Last run ${lastRun}.` : ""}</p>
        </section>
        {yearly.length > 0 && (
          <section>
            <SL right={`Strategy, then ${index}`}>Year by year</SL>
            <div className="years">
              {yearly.map(y => (
                <div key={y.year}><span className="secondary">{y.year}</span>
                  <div className="figure-lg" style={y.stratRet < 0 ? { color: K.negative } : undefined}>{signed(y.stratRet)}</div>
                  <span className="mono secondary" style={{ fontSize: 14 }}>{signed(y.benRet)}</span></div>
              ))}
            </div>
          </section>
        )}
      </div>

      <PaperTrackRecord />

      <div style={{ height: 8 }} />
      <More title="All 14 settings"><Params local={draft} setLocal={setDraft} onRun={run} running={running} /></More>
      <More title="Full statistics"><BacktestResults result={result} /></More>
      <More title="Tax and trading costs"><TaxCostBreakdown result={result} /></More>
    </div>
  );
}

export { BacktestPage };
