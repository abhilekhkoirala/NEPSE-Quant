import { Slider } from "../../components/forms/Slider.jsx";

const pct0 = (v) => `${(v * 100).toFixed(0)}%`;
const pct1 = (v) => `${(v * 100).toFixed(1)}%`;
const pct2 = (v) => `${(v * 100).toFixed(2)}%`;

function Params({ local, setLocal, onRun, running }) {
  const up = (k, v) => setLocal(p => ({ ...p, [k]: v }));
  return (<div>
    <div className="columns" style={{ "--cols": 4, columnGap: 40 }}>
    <div>
      <Slider label="Top N holdings" hint="Concentrated global equity count (2× rank-buffer hysteresis)." min={8} max={40} step={1} value={local.topN ?? 18} onChange={v => up("topN", v)} format={(v) => `${v} stocks`} />
      <Slider label="Trend gate MA" hint="NEPSE Index SMA dual-momentum filter (0d = off)." min={0} max={200} step={10} value={local.trendMA ?? 100} onChange={v => up("trendMA", v)} format={(v) => v === 0 ? "Off" : `${v}d`} />
      <Slider label="Rebalance" hint="Trading days between scheduled rebalances (saves NEPSE fees)." min={20} max={80} step={5} value={local.emb ?? 40} onChange={v => up("emb", v)} format={(v) => `${v}d`} />
      <Slider label="Momentum tilt" hint="Weight on 52w-high & sector momentum vs low-vol & topology." min={0} max={0.60} step={0.05} value={local.momBlend ?? 0.55} onChange={v => up("momBlend", v)} format={pct0} />
    </div>

    <div>
      <Slider label="Bear floor" hint="Minimum equity exposure when NEPSE is below its Trend Gate MA." min={0} max={0.50} step={0.05} value={local.bearFloor ?? 0} onChange={v => up("bearFloor", v)} format={pct0} />
      <Slider label="Cash yield" hint="Annualised FD/call yield earned on cash reserves (0% = conservative)." min={0} max={0.08} step={0.005} value={local.cashYield ?? 0} onChange={v => up("cashYield", v)} format={pct1} />
      <Slider label="Lookback" min={60} max={300} step={20} value={local.win} onChange={v => up("win", v)} format={(v) => `${v}d`} />
      <Slider label="Transaction cost" min={0.001} max={0.015} step={0.0005} value={local.txCost} onChange={v => up("txCost", v)} format={pct2} />
    </div>

      <div>
        <Slider label="Crisis exposure" hint="Exposure kept during crisis. Higher = more aggressive." min={0.10} max={1.0} step={0.05} value={local.crisisScale} onChange={v => up("crisisScale", v)} format={pct0} />
        <Slider label="Stress exposure" hint="Exposure kept during stress. 100% = no reduction." min={0.50} max={1.20} step={0.05} value={local.stressScale} onChange={v => up("stressScale", v)} format={pct0} />
        <Slider label="Max drawdown" hint="Drawdown before the risk shield triggers. Higher = more tolerant." min={0.05} max={0.40} step={0.01} value={local.ddFloor} onChange={v => up("ddFloor", v)} format={pct0} />
        <Slider label="Stop loss" hint="Per-stock loss before forced exit. Higher = more room to recover." min={0.03} max={0.30} step={0.01} value={local.stopLoss} onChange={v => up("stopLoss", v)} format={pct0} />
      </div>
      <div>
        <Slider label="Max position" hint="Max weight per stock. Higher = more concentrated bets." min={0.08} max={0.35} step={0.01} value={local.maxPos} onChange={v => up("maxPos", v)} format={pct0} />
        <Slider label="Target volatility" hint="Downside volatility target for position sizing." min={0.10} max={0.35} step={0.01} value={local.targetVol} onChange={v => up("targetVol", v)} format={pct0} />
      </div>
    </div>
    <button onClick={onRun} disabled={running} className={`btn btn-lg ${running ? "btn-ghost" : "btn-primary"}`} style={{ marginTop: 20 }}>{running ? "Running…" : "Run backtest"}</button>
  </div>);
}

export { Params };
