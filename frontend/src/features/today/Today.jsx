import { useEffect, useMemo, useState } from "react";
import { K, REGIME_LABELS } from "../../components/common/theme.js";
import { PageHeader } from "../../components/layout/PageHeader.jsx";
import { SL } from "../../components/layout/Panel.jsx";
import { IndexChart } from "../../components/charts/IndexChart.jsx";
import { shortDate, safeUrl } from "../../lib/format.js";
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
const fmtPct2 = v => (Number.isFinite(v) ? `${v >= 0 ? "+" : ""}${v.toFixed(2)}%` : "—");

// Why the model holds what it holds, in one line. Only states what the
// pipeline reported: the trend gate, the regime limit and the date it began.
function explain(result) {
  const since = shortDate(result.market?.currentRegimeSince, true);
  const tg = result.trendGateState;
  const parts = [];
  if (since) parts.push(`${REGIME_LABELS[result.lastRegime] || "This regime"} since ${since}.`);
  if (tg?.maLen > 0 && Number.isFinite(tg.pctVsMA)) {
    const side = tg.pctVsMA >= 0 ? "above" : "below";
    const effect = tg.currentScale === 0 ? ", so the model holds no shares"
      : tg.currentScale < 1 ? `, so the model limits shares to ${Math.round(tg.currentScale * 100)}%` : "";
    parts.push(`The index is ${Math.abs(tg.pctVsMA).toFixed(1)}% ${side} its ${tg.maLen}-day average${effect}.`);
  }
  return parts.join(" ");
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
      items.push({ head: `${head}.`, text: `The model's top ${topN} changed since the last run.`, link: "See the ranking", onClick: () => goTo("signals") });
    }
  }

  const catalysts = (filings?.recentCatalysts || []).filter(c => c.tickers?.length);
  const mine = catalysts.filter(c => c.tickers.some(t => held.has(t)));
  const top = [...(mine.length ? mine : catalysts)].sort((a, b) => Math.abs(b.catalyst_score) - Math.abs(a.catalyst_score))[0];
  if (top) {
    items.push({
      head: `${top.tickers[0]}${mine.length ? ", which you hold," : ""} ${CATALYST_HEADLINES[top.catalyst_type] || CATALYST_HEADLINES.other}`,
      text: top.summary, clamp: true,
      link: "Read the filing", href: safeUrl(top.source_url),
    });
  }

  const nrb = filings?.nrbMacro;
  if (nrb?.stance) {
    items.push({
      head: `NRB policy reads as ${nrb.stance}.`,
      text: `The model's limit from policy is ${Math.round(nrb.macro_exposure_scale * 100)}%.`,
      link: "Read the review", href: safeUrl(nrb.source_url),
    });
  }

  const rs = result.regimeSeries;
  for (let i = rs.length - 1; i > 0 && items.length < 3; i--) {
    if (rs[i].regime !== rs[i - 1].regime) {
      const name = r => (REGIME_LABELS[r] || r).toLowerCase();
      items.unshift({
        head: `The market moved from ${name(rs[i - 1].regime)} to ${name(rs[i].regime)}.`,
        text: rs[i].date ? `That was on ${shortDate(rs[i].date, true)}, and it is the latest change.` : "That is the latest change.",
        link: "See the regime", onClick: () => goTo("regime"),
      });
      break;
    }
  }
  return items.slice(0, 3);
}

function Today({ result, portfolioCount, refreshKey, goTo, onSelectTicker }) {
  const [bridge, setBridge] = useState(null);
  const [filings, setFilings] = useState(null);
  const [picks, setPicks] = useState(null);
  const [ledger, setLedger] = useState(null);

  useEffect(() => {
    let cancelled = false;
    filingsApi.getFilings().then(d => { if (!cancelled) setFilings(d); }).catch(() => {});
    signalsApi.getPicks().then(d => { if (!cancelled) setPicks(d); }).catch(() => {});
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
  const title = invested === 0 && result.lastRegime === "calm"
    ? "The market is calm, but the model is fully in cash."
    : `The market is ${state}. The model is ${invested === 0 ? "fully in cash" : `${invested}% invested`}.`;

  const trades = (bridge || []).filter(b => b.action !== "HOLD" && b.units !== 0).length;
  const action = portfolioCount === 0 ? "Import your portfolio"
    : trades > 0 ? `Review ${trades} trade${trades > 1 ? "s" : ""}` : "View your portfolio";

  return (<>
    <PageHeader title={title} subtitle={explain(result)}
      right={<button className="btn btn-primary btn-lg" onClick={() => goTo("portfolio", trades > 0 ? "bridge" : "holdings")}>{action}</button>} />
    <IndexChart market={result.market} />

    <hr className="divider" />
    <SL right={<button className="link" onClick={() => goTo("signals")}>All {ranked.length} stocks</button>}>Stock picker</SL>
    {picks ? (
      <StockPickerPanel picks={picks} onSelectTicker={onSelectTicker} />
    ) : top.length === 0 ? (
      <p className="note">No stocks pass the current filters. Loosen them on the Backtest page.</p>
    ) : (
      <TopRanking rows={top} topN={topN} onSelectTicker={onSelectTicker} />
    )}

    {ledger?.loaded && (
      <div className="ledger-strip">
        <span className="secondary">
          Live paper ledger ({ledger.sessions === 0 ? `Day 0 locked ${shortDate(ledger.inceptionDate)}` : `${ledger.sessions} session${ledger.sessions === 1 ? "" : "s"}`}):{" "}
          <span className="mono" style={{ color: K.text }}>Leaders {fmtPct2(ledger.summary?.topLeaders?.retPct)}</span>
          {" · "}
          <span className="mono" style={{ color: K.text }}>Catch-Up {fmtPct2(ledger.summary?.peerCatchUp?.retPct)}</span>
          {" · "}
          <span className="mono muted">NEPSE {fmtPct2(ledger.summary?.benchmark?.retPct)}</span>
        </span>
        <button type="button" className="link" onClick={() => goTo("backtest")}>See track record</button>
      </div>
    )}

    {changes.length > 0 && (<>
      <hr className="divider" />
      <SL>What changed</SL>
      <div className="three-up">
        {changes.map(c => (
          <div className="change" key={c.head}>
            <p className={c.clamp ? "clamp" : undefined}><strong>{c.head}</strong> {c.text}</p>
            {c.href ? <a className="link" href={c.href} target="_blank" rel="noopener noreferrer">{c.link}</a>
              : c.onClick ? <button className="link" onClick={c.onClick}>{c.link}</button> : null}
          </div>
        ))}
      </div>
    </>)}
  </>);
}

export { Today };
