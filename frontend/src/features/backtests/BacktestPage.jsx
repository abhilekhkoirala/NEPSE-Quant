import { useEffect, useState } from "react";
import { PageHeader } from "../../components/layout/PageHeader.jsx";
import { More } from "../../components/common/More.jsx";
import { Line, ShowMore } from "../../components/common/Lines.jsx";
import { GrowthChart } from "../../components/charts/GrowthChart.jsx";
import { REGIME_LABELS } from "../../components/common/theme.js";
import { monthOfYear, shortDate, signedPct } from "../../lib/format.js";
import { PRESETS, presetOf } from "./presets.js";
import { Rules } from "./Rules.jsx";
import { PaperTrackRecord } from "./PaperTrackRecord.jsx";

// Every stretch between two trades, newest first, after costs and tax.
function Periods({ periods }) {
  const rows = [...periods].reverse();
  const dates = r => (!r.startDate ? `Days ${r.startDay} to ${r.endDay}` : r.startDate === r.endDate ? shortDate(r.startDate, true)
    : `${shortDate(r.startDate, r.startDate.slice(0, 4) !== r.endDate.slice(0, 4))} to ${shortDate(r.endDate, true)}`);
  return (
    <ShowMore items={rows} first={12} step={24} render={(r, i) => (
      <Line wide key={i} name={dates(r)} text={`${REGIME_LABELS[r.regime] || r.regime} market. Fees took ${(r.txCostFrac * 100).toFixed(1)}%.`} end={signedPct(r.netOfTax)} />
    )} />
  );
}

// What the strategy would have done, in one sentence and one drawing, then
// four numbers, the years, the live record and the rules.
function BacktestPage({ result, params, setParams, onRun, running, lastRun }) {
  const [draft, setDraft] = useState(params);
  const [periods, setPeriods] = useState(false);
  useEffect(() => { setDraft(params); }, [params]);
  const changed = Object.keys(draft).some(k => draft[k] !== params[k]);
  const run = () => { setParams(draft); onRun(draft); };

  const { m, curve, periodTotals: cost } = result;
  const index = result.benchmarkLabel || "Benchmark";
  const money = pct => (100 + pct).toFixed(1);
  const start = curve?.[0]?.date;
  const yearly = result.yearlyBreakdown || [];
  const lost = v => (Number.isFinite(v) ? `${Math.abs(v).toFixed(1)}%` : "—");

  return (
    <div>
      <PageHeader title={`Rs. 100 became Rs. ${money(m.totRet)}.`}
        subtitle={`${start ? `Since ${monthOfYear(start)}, a` : "A"}fter costs and tax. The ${index} would have made it Rs. ${money(m.benRet)}.`}
        right={<div style={{ display: "flex", gap: 24, flexWrap: "wrap", alignItems: "center" }}>
          <div role="group" aria-label="How much risk" className="risk">
            {PRESETS.map(p => (
              <button key={p.id} type="button" aria-pressed={presetOf(draft) === p.id} disabled={running} onClick={() => setDraft(d => ({ ...d, ...p.params }))}>{p.label}</button>
            ))}
          </div>
          {(changed || running) && <button type="button" className="btn btn-primary btn-lg" disabled={running} onClick={run}>{running ? "Running…" : "Run backtest"}</button>}
        </div>} />

      <GrowthChart curve={curve} benchmarkLabel={index} />

      <section className="calm-section">
        <h2 className="calm-title">A closer look</h2>
        <div className="four-figures">
          {[[signedPct(m.maxDD), "Worst fall"], [lost(m.annVol), "Swings in a year"], [lost(cost?.totalTxCost), "Lost to fees"], [lost(cost?.totalCGT), "Lost to tax"]].map(([v, label]) => (
            <div key={label}><div className="big-figure">{v}</div><p>{label}</p></div>
          ))}
        </div>
        {result.periods?.length > 0 && <p className="calm-foot"><button type="button" className="link" aria-expanded={periods} onClick={() => setPeriods(p => !p)}>{periods ? "Hide the trading periods" : "See every trading period"}</button></p>}
        {periods && <div style={{ marginTop: 12 }}><Periods periods={result.periods} /></div>}
      </section>

      {yearly.length > 0 && (
        <section className="calm-section">
          <h2 className="calm-title" style={{ marginBottom: 4 }}>Year by year</h2>
          <p className="calm-about" style={{ marginTop: 0 }}>The strategy, with the {index} below it.</p>
          <div className="years">
            {yearly.map(y => (
              <div key={y.year}><span className="secondary">{y.year}</span>
                <div className="figure-lg">{signedPct(y.stratRet)}</div>
                <span className="secondary">{signedPct(y.benRet)}</span></div>
            ))}
          </div>
          <p className="calm-foot">Tested only on stocks still listed today, which makes past results look better than they were.</p>
        </section>
      )}

      <PaperTrackRecord />

      <div className="calm-section" />
      <More title="Change the rules"><Rules draft={draft} setDraft={setDraft} onRun={run} running={running} />{lastRun && <p className="note">Last run {lastRun}.</p>}</More>
    </div>
  );
}

export { BacktestPage };
