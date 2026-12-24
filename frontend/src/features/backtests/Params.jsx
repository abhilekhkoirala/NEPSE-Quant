import { useState, useEffect } from "react";
import { K, SP } from "../../components/common/theme.js";
import { SL } from "../../components/layout/Panel.jsx";
import { Slider } from "../../components/forms/Slider.jsx";

const pct0 = (v) => `${(v * 100).toFixed(0)}%`;
const pct1 = (v) => `${(v * 100).toFixed(1)}%`;
const pct2 = (v) => `${(v * 100).toFixed(2)}%`;

function Params({ params, setParams, onRun, running }) {
  const [local, setLocal] = useState({ ...params });
  const [preset, setPreset] = useState(null);
  useEffect(() => { setLocal({ ...params }); }, [params]);
  const up = (k, v) => { setLocal(p => ({ ...p, [k]: v })); setPreset(null); };

  const applyPreset = (key) => {
    const p = key === "growth"
      ? { ...local, topN: 18, trendMA: 0, bearFloor: 0.0, emb: 60, crisisScale: 0.65, stressScale: 1.0, ddFloor: 0.35, stopLoss: 0.30, momBlend: 0.60, maxPos: 0.15, targetVol: 0.35 }
      : key === "balanced"
        ? { ...local, topN: 18, trendMA: 50, bearFloor: 0.0, emb: 60, crisisScale: 0.45, stressScale: 0.95, ddFloor: 0.25, stopLoss: 0.28, momBlend: 0.55, maxPos: 0.15, targetVol: 0.30 }
        : { ...local, topN: 24, trendMA: 50, bearFloor: 0.0, emb: 60, crisisScale: 0.25, stressScale: 0.85, ddFloor: 0.18, stopLoss: 0.22, momBlend: 0.40, maxPos: 0.12, targetVol: 0.22 };
    setLocal(p);
    setPreset(key);
  };

  return (<div>
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: SP.lg, flexWrap: "wrap", gap: SP.sm }}>
      <SL style={{ marginBottom: 0 }}>Strategy Parameters</SL>
      <div style={{ display: "flex", alignItems: "center", gap: SP.md }}>
        <div style={{ display: "flex" }}>
          {[["preserve", "Preserve"], ["balanced", "Balanced"], ["growth", "Growth"]].map(([key, label], i) => (
            <button
              key={key}
              onClick={() => applyPreset(key)}
              className={`btn-segment${preset === key ? " active" : ""}`}
              style={{ borderRadius: i === 0 ? "6px 0 0 6px" : i === 2 ? "0 6px 6px 0" : 0, marginLeft: i > 0 ? -1 : 0 }}
            >{label}</button>
          ))}
        </div>
        <button onClick={() => onRun({ ...local })} disabled={running} className={running ? "btn btn-ghost" : "btn btn-primary"}>{running ? "Running…" : "Run Backtest"}</button>
      </div>
    </div>

    <div className="grid-responsive" style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: `0 ${SP.xl}px` }}>
      <Slider label="Top N holdings" hint="Concentrated global equity count (2× rank-buffer hysteresis)." min={8} max={40} step={1} value={local.topN ?? 18} onChange={v => up("topN", v)} format={(v) => `${v} stocks`} />
      <Slider label="Trend gate MA" hint="NEPSE Index SMA dual-momentum filter (0d = off)." min={0} max={200} step={10} value={local.trendMA ?? 100} onChange={v => up("trendMA", v)} format={(v) => v === 0 ? "Off" : `${v}d`} />
      <Slider label="Rebalance" hint="Trading days between scheduled rebalances (saves NEPSE fees)." min={20} max={80} step={5} value={local.emb ?? 40} onChange={v => up("emb", v)} format={(v) => `${v}d`} />
      <Slider label="Momentum tilt" hint="Weight on 52w-high & sector momentum vs low-vol & topology." min={0} max={0.60} step={0.05} value={local.momBlend ?? 0.30} onChange={v => up("momBlend", v)} format={pct0} />
    </div>

    <div className="grid-responsive" style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: `0 ${SP.xl}px` }}>
      <Slider label="Bear floor" hint="Minimum equity exposure when NEPSE is below its Trend Gate MA." min={0} max={0.50} step={0.05} value={local.bearFloor ?? 0} onChange={v => up("bearFloor", v)} format={pct0} />
      <Slider label="Cash yield" hint="Annualised FD/call yield earned on cash reserves (0% = conservative)." min={0} max={0.08} step={0.005} value={local.cashYield ?? 0} onChange={v => up("cashYield", v)} format={pct1} />
      <Slider label="Lookback" min={60} max={300} step={20} value={local.win} onChange={v => up("win", v)} format={(v) => `${v}d`} />
      <Slider label="Transaction cost" min={0.001} max={0.015} step={0.0005} value={local.txCost} onChange={v => up("txCost", v)} format={pct2} />
    </div>

    <div style={{ borderTop: `1px solid ${K.border}`, marginTop: SP.sm, paddingTop: SP.lg }}>
      <div className="section-eyebrow" style={{ marginBottom: SP.md }}>Risk Controls</div>
      <div className="grid-responsive" style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: `0 ${SP.xl}px` }}>
        <Slider label="Crisis exposure" hint="Exposure kept during crisis. Higher = more aggressive." min={0.10} max={1.0} step={0.05} value={local.crisisScale} onChange={v => up("crisisScale", v)} format={pct0} />
        <Slider label="Stress exposure" hint="Exposure kept during stress. 100% = no reduction." min={0.50} max={1.20} step={0.05} value={local.stressScale} onChange={v => up("stressScale", v)} format={pct0} />
        <Slider label="Max drawdown" hint="Drawdown before the risk shield triggers. Higher = more tolerant." min={0.05} max={0.40} step={0.01} value={local.ddFloor} onChange={v => up("ddFloor", v)} format={pct0} />
        <Slider label="Stop loss" hint="Per-stock loss before forced exit. Higher = more room to recover." min={0.03} max={0.30} step={0.01} value={local.stopLoss} onChange={v => up("stopLoss", v)} format={pct0} />
      </div>
      <div className="grid-responsive" style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: `0 ${SP.xl}px` }}>
        <Slider label="Max position" hint="Max weight per stock. Higher = more concentrated bets." min={0.08} max={0.35} step={0.01} value={local.maxPos} onChange={v => up("maxPos", v)} format={pct0} />
        <Slider label="Target volatility" hint="Downside volatility target for position sizing." min={0.10} max={0.35} step={0.01} value={local.targetVol} onChange={v => up("targetVol", v)} format={pct0} />
      </div>
    </div>
  </div>);
}

export { Params };
