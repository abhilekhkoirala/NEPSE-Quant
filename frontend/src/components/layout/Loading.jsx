import { useState } from "react";
import { REGIME_LABELS } from "../common/theme.js";
import { PageHeader } from "./PageHeader.jsx";
import { SL } from "./Panel.jsx";
import { IndexChart } from "../charts/IndexChart.jsx";
import { TopRanking } from "../../features/today/TopRanking.jsx";
import { readLastVisit } from "../../lib/lastVisit.js";
import { shortDate } from "../../lib/format.js";

// Shown until the first full load is ready. A returning visitor sees the
// market as it was on their last visit, clearly dated. A first-time visitor
// sees the outline of the Today page. `pct` is the real boot step.
function Loading({ phase, pct, tabs }) {
  const [last] = useState(readLastVisit);
  const date = last && shortDate(last.asOfDate);

  return (
    <div className="app-shell">
      <div className="load-bar" style={{ transform: `scaleX(${pct / 100})` }} />
      <header className="topbar">
        <span className="topbar-brand">NEPSEQuant</span>
        <div className="topbar-nav load-nav" aria-hidden="true">
          {tabs.map(t => <span key={t.id} className="topbar-nav-item">{t.navLabel}</span>)}
        </div>
        {last && <span className="topbar-status">Prices from {date}</span>}
      </header>
      <main className="workspace" aria-busy="true">
        {last ? <LastVisit last={last} date={date} phase={phase} /> : <Outline phase={phase} />}
      </main>
    </div>
  );
}

function LastVisit({ last, date, phase }) {
  const regime = (REGIME_LABELS[last.regime] || "unclear").toLowerCase();
  const state = ["stress", "crisis"].includes(regime) ? `in ${regime}` : regime;
  return (<>
    <PageHeader title={`The market was ${state} on ${date}.`}
      subtitle={<>These numbers are from your last visit. <span role="status">{phase}…</span></>} />
    <div className="load-old">
      <IndexChart market={last.market} />
      <hr className="divider" />
      <SL>Top of the ranking</SL>
      <TopRanking rows={last.top} topN={last.topN} />
    </div>
  </>);
}

function Outline({ phase }) {
  return (<>
    <p className="load-phase" role="status">{phase}…</p>
    <div className="load-outline" aria-hidden="true">
      <div className="load-block load-title" />
      <div className="load-block load-subtitle" />
      <div className="load-block index-chart-plot" />
      <hr className="divider" />
      <div className="three-up rank-cols">
        {[0, 1, 2].map(c => (
          <div key={c}>
            {[0, 1, 2, 3].map(r => (
              <div className="rank-row" key={r}>
                <span className="load-block load-line" />
                <span className="load-block load-line" style={{ width: 72 + ((c + r) % 3) * 16 }} />
                <span className="load-block load-line" style={{ width: 56 }} />
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  </>);
}

export { Loading };
