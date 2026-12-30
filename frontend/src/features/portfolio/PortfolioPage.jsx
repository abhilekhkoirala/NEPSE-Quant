import { useState } from "react";
import { SP } from "../../components/common/theme.js";
import { CollapsiblePanel } from "../../components/common/CollapsiblePanel.jsx";
import { Tabs } from "../../components/common/Tabs.jsx";
import { PortfolioSnapshot } from "./PortfolioSnapshot.jsx";
import { PortfolioUpload } from "./PortfolioUpload.jsx";
import { PortfolioTab } from "./PortfolioTab.jsx";
import { OptimalHoldings } from "./OptimalHoldings.jsx";
import { CashAllocator } from "./CashAllocator.jsx";
import { BridgeTrades } from "./BridgeTrades.jsx";

const SUB_TABS = [
  { id: "holdings", label: "Holdings" },
  { id: "optimal", label: "Model portfolio" },
  { id: "cash", label: "Invest cash" },
  { id: "bridge", label: "Trades" },
];

// One nav destination for everything portfolio-related. The four tools
// used to each be a separate top-level nav item; they're the same
// components with the same props here, just reached through a secondary
// tab strip so "Portfolio" doesn't cost four rows in the primary nav.
function PortfolioPage({ result, userPortfolioCount, refreshKey, onUploaded, initialSub }) {
  const [sub, setSub] = useState(initialSub || "holdings");
  const importPanel = (
      <div style={{ marginBottom: SP.xl }}>
        <CollapsiblePanel title="Import portfolio" defaultOpen={userPortfolioCount === 0} right={userPortfolioCount > 0 ? `${userPortfolioCount} holdings on file` : null}>
          <PortfolioUpload onUploaded={onUploaded} />
        </CollapsiblePanel>
      </div>
  );
  return (
    <div>
      {userPortfolioCount === 0 && importPanel}
      <Tabs items={SUB_TABS} active={sub} onChange={setSub} />
      <div className="grid-table-scroll">
        {sub === "holdings" && <PortfolioTab result={result} userPortfolioCount={userPortfolioCount} refreshKey={refreshKey} />}
        {sub === "optimal" && <OptimalHoldings result={result} refreshKey={refreshKey} />}
        {sub === "cash" && <CashAllocator result={result} />}
        {sub === "bridge" && <BridgeTrades result={result} userPortfolioCount={userPortfolioCount} refreshKey={refreshKey} />}
      </div>
      <hr className="divider" />
      {userPortfolioCount > 0 && importPanel}
      <PortfolioSnapshot result={result} />
    </div>
  );
}

export { PortfolioPage };
