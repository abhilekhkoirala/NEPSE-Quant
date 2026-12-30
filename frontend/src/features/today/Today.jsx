import { useEffect, useMemo, useState } from "react";
import { REGIME_LABELS } from "../../components/common/theme.js";
import { PageHeader } from "../../components/layout/PageHeader.jsx";
import { SL } from "../../components/layout/Panel.jsx";
import { IndexChart } from "../../components/charts/IndexChart.jsx";
import { shortDate, safeUrl } from "../../lib/format.js";
import { describeFilings } from "../../lib/filings.js";
import { rankStocks } from "../../lib/ranking.js";
import { TopRanking } from "./TopRanking.jsx";
import { StockPickerPanel } from "./StockPickerPanel.jsx";
import portfolioApi from "../../lib/api/portfolio.js";
import filingsApi from "../../lib/api/filings.js";
import signalsApi from "../../lib/api/signals.js";
import paperLedgerApi from "../../lib/api/paperLedger.js";

const CATALYST_HEADLINES = {
  dividend: "announced a dividend.",
  bonus_share: "announced bonus shares.",
  financial_report: "published results.",
  agm: "called its AGM.",
  right_share_dilution: "announced a right share.",
  lockin_expiry: "has a lock-in expiring.",
  red_flag: "has a warning in its filings.",
  other: "published a notice.",
};

const list = xs => xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
const fmtPct = v => (Number.isFinite(v) ? `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(1)}%` : "—");

// Why the model holds what it holds, in one or two sentences. Only states what
// the pipeline reported: the trend gate, the regime limit and the date it began.
function explain(result, invested) {
  const since = shortDate(result.market?.currentRegimeSince, true);
  const tg = result.trendGateState;
  const start = since ? `${REGIME_LABELS[result.lastRegime] || "This regime"} since ${since}. ` : "";
  const holds = invested === 0 ? "The model is fully in cash" : `The model is ${invested}% invested`;
  if (!(tg?.maLen > 0) || !Number.isFinite(tg.pctVsMA)) return `${start}${holds}.`;
  const where = `${Math.abs(tg.pctVsMA).toFixed(1)}% ${tg.pctVsMA >= 0 ? "above" : "below"} its ${tg.maLen}-day average`;
  if (!(tg.currentScale < 1)) return `${start}${holds}. The index is ${where}.`;
  return tg.pctVsMA < 0 ? `${start}${holds}, because the index is ${where}.`
    : `${start}${holds}. The index is ${where}, but the rise is not confirmed yet.`;
}

function buildChanges({ result, ranked, topN, filings, held, goTo }) {
  const items = [];
  if (ranked.some(d => d.prevRank != null)) {
    const joined = ranked.filter(d => d.rank <= topN && d.prevRank > topN).map(d => d.ticker);
    const left = ranked.filter(d => d.rank > topN && d.prevRank != null && d.prevRank <= topN).map(d => d.ticker);
    if (joined.length || left.length) {
      const head = [
        joined.length && `${list(joined.slice(0, 3))} ${joined.length > 1 ? "are" : "is"} in`,
        left.length && `${list(left.slice(0, 3))} ${left.length > 1 ? "are" : "is"} out`,
      ].filter(Boolean).join(", ");
      items.push({ head: `${head}.`, text: `The model's top ${topN} changed since the last run.`, onClick: () => goTo("signals") });
    }
  }

  const catalysts = (filings?.recentCatalysts || []).filter(c => c.tickers?.length);
  const mine = catalysts.filter(c => c.tickers.some(t => held.has(t)));
  const top = [...(mine.length ? mine : catalysts)].sort((a, b) => Math.abs(b.catalyst_score) - Math.abs(a.catalyst_score))[0];
  if (top) {
    items.push({
      head: `${top.tickers.find(t => held.has(t)) ?? top.tickers[0]}${mine.length ? ", which you hold," : ""} ${CATALYST_HEADLINES[top.catalyst_type] || CATALYST_HEADLINES.other}`,
      text: describeFilings([top])[0]?.text ?? top.summary,
      href: safeUrl(top.source_url),
    });
  }

  const nrb = filings?.nrbMacro;
  if (nrb?.stance) {
    items.push({
      head: `NRB policy reads as ${nrb.stance}.`,
      text: `The model's limit from policy is ${Math.round(nrb.macro_exposure_scale * 100)}%.`,
      href: safeUrl(nrb.source_url),
    });
  }

  const rs = result.regimeSeries;
  // The same date as in the headline. A reading's own date is a day earlier.
  const since = shortDate(result.market?.currentRegimeSince, true);
  for (let i = rs.length - 1; i > 0 && items.length < 3; i--) {
    if (rs[i].regime !== rs[i - 1].regime) {
      const name = r => (REGIME_LABELS[r] || r).toLowerCase();
      items.unshift({
        head: `The market moved from ${name(rs[i - 1].regime)} to ${name(rs[i].regime)}.`,
        text: since ? `That was on ${since}, and it is the latest change.` : "That is the latest change.",
        onClick: () => goTo("regime"),
      });
      break;
    }
  }
  return items.slice(0, 3);
}

function Today({ result, portfolioCount, refreshKey, goTo, onSelectTicker }) {
  const [bridge, setBridge] = useState(null);
  const [filings, setFilings] = useState(null);
  const [picks, setPicks] = useState(null); // null while loading, false if it failed
  const [ledger, setLedger] = useState(null);

  useEffect(() => {
    let cancelled = false;
    filingsApi.getFilings().then(d => { if (!cancelled) setFilings(d); }).catch(() => {});
    signalsApi.getPicks().then(d => { if (!cancelled) setPicks(d); }).catch(() => { if (!cancelled) setPicks(false); });
    paperLedgerApi.getLedger().then(d => { if (!cancelled) setLedger(d); }).catch(() => {});
    return () => { cancelled = true; };
  }, [result.id]);
  useEffect(() => {
    let cancelled = false;
    setBridge(null);
    if (portfolioCount > 0) portfolioApi.getBridgeTrades().then(d => { if (!cancelled) setBridge(d.bridge); }).catch(() => {});
    return () => { cancelled = true; };
  }, [result.id, refreshKey, portfolioCount]);

  const topN = result.params?.topN ?? 18;
  const ranked = useMemo(() => rankStocks(result), [result]);
  const top = ranked.slice(0, 12).map(d => ({ ...d, price: result.lastPriceByTicker?.[d.ticker] }));
  const held = new Set((bridge || []).filter(b => b.inPortfolio).map(b => b.ticker));
  const changes = buildChanges({ result, ranked, topN, filings, held, goTo });

  const invested = Math.round(result.signalData.reduce((a, d) => a + Math.max(0, d.weight), 0) * 100);
  const regime = (REGIME_LABELS[result.lastRegime] || "unclear").toLowerCase();
  const state = regime === "calm" || regime === "fragmented" || regime === "unclear" ? regime : `in ${regime}`;
  const title = `The market is ${state}.`;

  const trades = (bridge || []).filter(b => b.action !== "HOLD" && b.units !== 0).length;
  const action = portfolioCount === 0 ? "Import your portfolio"
    : trades > 0 ? `Review ${trades} trade${trades > 1 ? "s" : ""}` : "View your portfolio";

  return (<>
    <PageHeader title={title} subtitle={explain(result, invested)}
      right={<button className="btn btn-primary btn-lg" onClick={() => goTo("portfolio", trades > 0 ? "bridge" : "holdings")}>{action}</button>} />
    <IndexChart market={result.market} />

    <div className="calm-section">
      {picks ? (
        <StockPickerPanel picks={picks} total={ranked.length} onSelectTicker={onSelectTicker} onSeeAll={() => goTo("signals")} />
      ) : picks === null ? <div className="calm-wait" /> : top.length === 0 ? (
        <p className="note">No stocks pass the current filters. Loosen them on the Backtest page.</p>
      ) : (<>
        <SL right={<button className="link" onClick={() => goTo("signals")}>All {ranked.length} stocks</button>}>Top of the ranking</SL>
        <TopRanking rows={top} topN={topN} onSelectTicker={onSelectTicker} />
      </>)}
      {ledger?.loaded && ledger.sessions > 0 && (
        <button type="button" className="calm-record" onClick={() => goTo("backtest")}>
          After {ledger.sessions} trading day{ledger.sessions === 1 ? "" : "s"} live, the leaders are at {fmtPct(ledger.summary?.topLeaders?.retPct)} and the NEPSE Index is at {fmtPct(ledger.summary?.benchmark?.retPct)}.
        </button>
      )}
    </div>

    {changes.length > 0 && (
      <section className="calm-section" aria-label="What changed">
        <h2 className="calm-title">What changed</h2>
        <div className="calm-list">
          {changes.map(c => {
            const body = <><span className="calm-head">{c.head}</span><span className="calm-text">{c.text}</span></>;
            return c.href ? <a key={c.head} className="calm-row calm-change" href={c.href} target="_blank" rel="noopener noreferrer">{body}</a>
              : c.onClick ? <button type="button" key={c.head} className="calm-row calm-change" onClick={c.onClick}>{body}</button>
                : <div key={c.head} className="calm-row calm-change">{body}</div>;
          })}
        </div>
      </section>
    )}
  </>);
}

export { Today };
