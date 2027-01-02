import { useState } from "react";
import { rs, pct } from "../../components/common/PercentLines.jsx";
import { Line, ShowMore } from "../../components/common/Lines.jsx";
import portfolioApi from "../../lib/api/portfolio.js";
import { Outlook } from "./PortfolioTab.jsx";

// `at most` figures match the caps in backend/src/quant/portfolioTools.js.
const STYLES = [["conservative", "careful, at most 15% in each"], ["balanced", "balanced, at most 22% in each"], ["aggressive", "bold, at most 30% in each"]];

// What to buy with new money. The split is worked out by POST
// /api/portfolio/cash-allocation; this collects the three choices.
function CashAllocator({ result, onSelectTicker }) {
  const eligible = result.signalData.filter(d => d.weight > 0).length;
  const most = Math.min(15, eligible);
  const [cash, setCash] = useState("");
  const [count, setCount] = useState(Math.min(10, most));
  const [style, setStyle] = useState("balanced");
  const [plan, setPlan] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  if (!eligible) return <p className="calm-lead">The model is in cash, so it wouldn't buy anything with new money right now.</p>;

  const amount = parseFloat(cash.replace(/,/g, ""));
  const submit = async e => {
    e.preventDefault();
    if (!(amount > 0) || loading) return;
    setLoading(true); setError(null);
    try { setPlan(await portfolioApi.getCashAllocation(amount, count, style)); }
    catch (err) { setError(err); }
    finally { setLoading(false); }
  };
  const from = Math.min(3, most);

  return (<>
    {result.trendGateState?.currentState === "bear" && (
      <p className="calm-about">The model has only {Math.round((result.combinedScale ?? 0) * 100)}% of its money in shares now, because the index is weak. This plan puts in the full amount you enter.</p>
    )}
    <form className="rules" onSubmit={submit}>
      <p>
        Invest Rs. <input value={cash} onChange={e => setCash(e.target.value)} inputMode="numeric" placeholder="500,000" aria-label="Amount to invest, in rupees" /> in
        up to <select value={count} onChange={e => setCount(+e.target.value)} aria-label="How many stocks">
          {Array.from({ length: most - from + 1 }, (_, i) => from + i).map(n => <option key={n} value={n}>{n} stock{n === 1 ? "" : "s"}</option>)}
        </select>. Be <select value={style} onChange={e => setStyle(e.target.value)} aria-label="How much risk">
          {STYLES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>.
      </p>
      <button className="btn btn-primary btn-lg" disabled={loading || !(amount > 0)}>{loading ? "Working it out…" : "See what to buy"}</button>
    </form>
    {error && <p className="note" role="alert">{error.message}</p>}
    {plan && (
      <div style={{ marginTop: 48 }} aria-live="polite">
        {plan.rows.length === 0 ? <p className="calm-lead">No stock fits these choices.</p> : (
          <ShowMore items={plan.rows} first={15} render={h => (
            <Line key={h.ticker} name={h.ticker} onClick={() => onSelectTicker?.(h.ticker)}
              text={h.units > 0 ? `Buy ${h.units.toLocaleString("en-US")} share${h.units === 1 ? "" : "s"}, ${pct(h.actualAlloc / plan.cash)} of the money` : "Its part is less than the price of one share"}
              end={rs(h.units > 0 ? h.actualAlloc : 0)} />
          )} />
        )}
        {plan.leftover >= 1 && <p className="calm-foot">{rs(plan.leftover)} is left over, because you can only buy whole shares.</p>}
        <Outlook projection={plan.projection} start="With this plan" />
        <p className="note">Check prices with your broker before you buy.</p>
      </div>
    )}
  </>);
}

export { CashAllocator };
