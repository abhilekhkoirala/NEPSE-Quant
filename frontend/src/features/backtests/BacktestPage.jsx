import { Params } from "./Params.jsx";
import { BacktestResults } from "./BacktestResults.jsx";
import { TaxCostBreakdown } from "./TaxCostBreakdown.jsx";

// Settings beside the result they produce, so a change and its effect are
// visible together. On phones the settings sit on top, folded away.
function BacktestPage({ result, params, setParams, onRun, running }) {
  return (
    <div className="backtest-grid">
      <aside><Params params={params} setParams={setParams} onRun={onRun} running={running} /></aside>
      <div style={{ minWidth: 0 }}>
        <BacktestResults result={result} />
        <hr className="divider" />
        <TaxCostBreakdown result={result} />
      </div>
    </div>
  );
}

export { BacktestPage };
