import { useEffect, useMemo, useState } from "react";
import { PageHeader } from "../../components/layout/PageHeader.jsx";
import { GapChart } from "../../components/charts/GapChart.jsx";
import { More } from "../../components/common/More.jsx";
import { Tabs } from "../../components/common/Tabs.jsx";
import portfolioApi from "../../lib/api/portfolio.js";
import { PortfolioSnapshot } from "./PortfolioSnapshot.jsx";
import { PortfolioUpload } from "./PortfolioUpload.jsx";
import { PortfolioTab } from "./PortfolioTab.jsx";
import { OptimalHoldings } from "./OptimalHoldings.jsx";
import { CashAllocator } from "./CashAllocator.jsx";
import { BridgeTrades } from "./BridgeTrades.jsx";

const SUB_TABS = [
  { id: "bridge", label: "Trades" },
  { id: "holdings", label: "Holdings" },
  { id: "optimal", label: "Model portfolio" },
  { id: "cash", label: "Invest cash" },
];
const MAX_ROWS = 24;

// Your holdings against the model: the headline and the drawing say how far
// apart they are, and the tabs hold the tools to close the gap.
function PortfolioPage({ result, userPortfolioCount, refreshKey, onUploaded, initialSub }) {
  const has = userPortfolioCount > 0;
  const [sub, setSub] = useState(initialSub || "bridge");
  const [trades, setTrades] = useState({ data: null, error: null, loading: true });

  useEffect(() => {
    let cancelled = false;
    if (!has) { setTrades({ data: null, error: null, loading: false }); return; }
    setTrades({ data: null, error: null, loading: true });
    portfolioApi.getBridgeTrades()
      .then(data => { if (!cancelled) setTrades({ data, error: null, loading: false }); })
      .catch(error => { if (!cancelled) setTrades({ data: null, error, loading: false }); });
    return () => { cancelled = true; };
  }, [result.id, refreshKey, has]);

  const { data } = trades;
  const rows = useMemo(() => (data?.bridge || [])
    .filter(b => !b.missingPrice && (b.currentWeight > 0 || b.targetWeight > 0))
    .map(b => ({ ticker: b.ticker, gap: ((b.currentWeight || 0) - (b.targetWeight || 0)) * 100 }))
    .sort((a, b) => Math.abs(b.gap) - Math.abs(a.gap)).slice(0, MAX_ROWS)
    // Biggest gaps apart from each other, so their names have room.
    .reduce((out, r, i) => (i % 2 ? [...out, r] : [r, ...out]), []), [data]);
  const count = (data?.bridge || []).filter(b => b.action !== "HOLD" && b.units !== 0).length;
  const inCash = !result.signalData.some(d => d.weight > 0);

  const title = !has ? "Import your portfolio."
    : !data ? "Your portfolio."
      : count === 0 ? "You match the model." : `${count} trade${count === 1 ? "" : "s"} to match the model.`;
  const worth = data?.hasPriceData ? ` worth Rs. ${Math.round(data.pricedValue).toLocaleString()}` : "";
  const subtitle = !has ? "Add your holdings to see what the model would change."
    : `You hold ${userPortfolioCount} stock${userPortfolioCount === 1 ? "" : "s"}${worth}.${inCash ? " The model is fully in cash, so it would sell everything." : ""}`;

  return (
    <div>
      <PageHeader title={title} subtitle={subtitle} />
      {has ? rows.length > 0 && <GapChart rows={rows} /> : (<>
        <PortfolioUpload onUploaded={onUploaded} />
        <p className="note">Use a CSV file with the columns Scrip and Current Balance, as most NEPSE brokers export it.</p>
      </>)}

      {has ? (<>
      <div style={{ height: 40 }} />
      <Tabs items={SUB_TABS} active={sub} onChange={setSub} />
      <div className="grid-table-scroll" style={{ paddingTop: 12 }}>
        {sub === "holdings" && <PortfolioTab result={result} userPortfolioCount={userPortfolioCount} refreshKey={refreshKey} />}
        {sub === "optimal" && <OptimalHoldings result={result} refreshKey={refreshKey} />}
        {sub === "cash" && <CashAllocator result={result} />}
        {sub === "bridge" && <BridgeTrades {...trades} />}
      </div>
      </>) : (<>
        <More title="Invest cash"><CashAllocator result={result} /></More>
        <More title="Model portfolio"><OptimalHoldings result={result} refreshKey={refreshKey} /></More>
      </>)}

      <More title="What the model holds, and its track record"><PortfolioSnapshot result={result} /></More>
      {has && <More title="Import a new portfolio file"><PortfolioUpload onUploaded={onUploaded} /></More>}
    </div>
  );
}

export { PortfolioPage };
