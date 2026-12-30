import { useMemo } from "react";
import { REGIME_LABELS } from "../../components/common/theme.js";
import { SL } from "../../components/layout/Panel.jsx";
import { RegimeMountains } from "../../components/charts/RegimeMountains.jsx";
import { SectorGrid } from "../../components/charts/SectorGrid.jsx";
import { More } from "../../components/common/More.jsx";
import { PageHeader } from "../../components/layout/PageHeader.jsx";
import { FilingsPanel } from "./FilingsPanel.jsx";
import { ExposurePanel } from "./ExposurePanel.jsx";
import { monthOfYear } from "../../lib/format.js";
import { sectorCorrelation, sectorGrid } from "../../lib/sectors.js";
import { RegimeAlerts } from "./RegimeAlerts.jsx";

// The news filter in one sentence. The limits are the backend's defaults, see
// backend/src/quant/newsSentiment.js.
function newsReading(ns) {
  const name = "News";
  if (!ns || ns.label === "insufficient") return { name, value: "—", about: "Too few recent stories to judge, so it changes nothing." };
  if (ns.label === "neutral") return { name, value: "—", about: "No stories to judge, so it changes nothing." };
  const bad = `${Math.round(ns.negFrac * 100)}%`;
  return ns.scale < 1
    ? { name, value: bad, about: `The share of recent news that is negative. It cuts the model's limit to ${Math.round(ns.scale * 100)}%.` }
    : { name, value: bad, about: "The share of recent news that is negative. From 40%, the model invests less." };
}

// How stocks move together, why the model holds what it holds, and the filings
// behind the policy and dilution limits. The technical readings sit in a drawer.
function Regime({ result, onSelectTicker, onFilingsRefreshed }) {
  const rs = result.regimeSeries;
  const counts = rs.reduce((g, p) => ({ ...g, [p.regime]: (g[p.regime] || 0) + 1 }), {});
  const last = rs[rs.length - 1] || {};

  const sectors = useMemo(() => sectorCorrelation(result), [result]);
  const grid = useMemo(() => sectorGrid(result), [result]);

  // Same 60-day change the Signals table shows.
  const breadth = { up: 0, down: 0 };
  result.signalData.forEach(d => {
    const p = d.sparkline60;
    if (p?.length > 1) breadth[p[p.length - 1] >= p[0] ? "up" : "down"]++;
  });

  // `last.avgCorr` is the reading the regime model uses.
  const c = last.avgCorr;
  const title = c == null ? "How stocks move together." : c > 0.6 ? "Stocks are moving together."
    : c > 0.35 ? "Stocks are partly moving together." : "Stocks are moving on their own.";
  const regimeName = (REGIME_LABELS[result.lastRegime] || "unclear").toLowerCase();
  const share = reg => Math.round(((counts[reg] || 0) / (rs.length || 1)) * 100);

  const readings = [
    { name: "How alike stocks move", value: c != null ? c.toFixed(2) : "—", about: "At 0 every stock goes its own way. At 1 they all move as one." },
    { name: "Market swings", value: last.realisedVol != null ? `${Math.round(last.realisedVol * 100)}%` : "—", about: "The size of a year's swings, at the pace of the last 20 trading days." },
    newsReading(result.newsSentiment),
  ];

  return (<div>
    <PageHeader title={title} subtitle={<>
      The market is {["stress", "crisis"].includes(regimeName) ? "in " : ""}{regimeName}.
      {sectors && ` ${sectors.closest.name} move together the most.${sectors.apart.name !== sectors.closest.name ? ` ${sectors.apart.name} follow the rest of the market the least.` : ""}`}
    </>} />
    <figure className="bleed" style={{ marginBottom: 0, marginTop: 0 }}>
      <RegimeMountains points={result.terrain?.points} />
      <figcaption className="bleed-pad"><p className="art-caption">Peaks are where many stocks move alike, and flat ground is where they don't.</p></figcaption>
    </figure>

    <hr className="divider" />
    <div className="columns">
      <ExposurePanel result={result} />
      <section>
        <SL right={rs[0]?.date ? `Since ${monthOfYear(rs[0].date)}` : null}>Time in each regime</SL>
        {["calm", "stress", "fragmented", "crisis"].map(reg => (
          <div key={reg} className="row"><span>{REGIME_LABELS[reg]}</span><span className="bar"><span style={{ width: `${share(reg)}%` }} /></span><span className="mono">{share(reg)}%</span></div>
        ))}
        <p className="note">{breadth.up} stocks are up over 60 days, and {breadth.down} are down.</p>
      </section>
    </div>

    <FilingsPanel onSelectTicker={onSelectTicker} onRefreshed={onFilingsRefreshed} />

    <div className="calm-section" />
    <More title="How alike the sectors are, and other readings">
      <p className="calm-about"><span className="wide-only">Brighter squares are sectors that move more alike. The last square in each row compares a sector's own stocks.</span><span className="phone-only">How closely the stocks in each sector move together. At 1 they move as one.</span></p>
      <SectorGrid rows={grid} />
      <div className="calm-list" style={{ marginTop: 56 }}>
        {readings.map(r => (
          <div key={r.name} className="calm-row calm-reading">
            <span className="calm-head">{r.name}</span><span className="calm-text">{r.about}</span><span className="mono calm-end">{r.value}</span>
          </div>
        ))}
      </div>
    </More>
    <More title="Every regime change"><RegimeAlerts result={result} /></More>
  </div>);
}

export { Regime };
