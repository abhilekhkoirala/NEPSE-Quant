import { useEffect, useState } from "react";
import { GrowthChart } from "../../components/charts/GrowthChart.jsx";
import { Line } from "../../components/common/Lines.jsx";
import { shortDate, signedPct } from "../../lib/format.js";
import paperLedgerApi from "../../lib/api/paperLedger.js";

const ENOUGH = 20; // trading days before the signal checks mean much
const STALE_DAYS = 10; // the T-bill rate is checked every trading day
const SIGNALS = [
  ["near52w", "Near the yearly high"], ["lowVol", "Small daily moves"], ["peerLead20", "Rising with similar stocks"],
  ["peerCatchUp", "Trailing similar stocks"], ["topo", "Similar stocks are strong"], ["catalysts", "Company filings"],
];

// T-bills move so slowly that one decimal would read 0% for months.
const tbillPct = v => signedPct(v, Math.abs(v) < 1 ? 2 : 1);

// How the picks did since they went live, checked at each NEPSE close after
// fees and tax by the backend. Nothing here is backfilled.
function PaperTrackRecord() {
  const [ledger, setLedger] = useState(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    paperLedgerApi.getLedger().then(d => { if (!cancelled) setLedger(d); }).catch(() => { if (!cancelled) setError(true); });
    return () => { cancelled = true; };
  }, []);

  const s = ledger?.summary || {}, days = ledger?.sessions || 0;
  const old = ledger?.modelHistory?.at(-1);
  const cash = s.balanced?.holdingsCount === 0 ? ", because it is in cash" : "";
  const bill = s.tbill;
  const staleRates = bill && Date.parse(ledger.lastDate) - Date.parse(bill.checkedAt) > STALE_DAYS * 86400000;
  const curve = (ledger?.entries || []).map(e => ({ date: e.date, equity: e.equities?.topLeaders, benchmark: e.equities?.benchmark, tbill: e.equities?.tbill }));
  const checks = SIGNALS.map(([k, name]) => ({ name, ...ledger?.rollingFactorIC?.[k] })).filter(r => r.samples >= ENOUGH && r.hitRate != null);
  return (
    <section className="calm-section">
      <h2 className="calm-title">Since it went live</h2>
      {error ? <p className="note" role="alert">The live record could not be loaded.</p>
        : !ledger ? <p className="note">Loading the live record…</p>
        : !ledger.loaded || days === 0 ? <p className="note">{ledger.inceptionDate ? `The picks were fixed on ${shortDate(ledger.inceptionDate, true)}. ` : ""}The first result comes after the next NEPSE close.</p>
        : (<>
          <div className="big-pair">
            <div><div className="big-figure">{signedPct(s.topLeaders?.retPct)}</div><p>The leaders since {shortDate(ledger.inceptionDate)}</p></div>
            <div><div className="big-figure secondary">{signedPct(s.benchmark?.retPct)}</div><p>NEPSE Index over the same days</p></div>
            {bill && <div><div className="big-figure secondary">{tbillPct(bill.retPct)}</div><p>T-bills, almost no risk</p></div>}
          </div>
          <div style={{ marginTop: 40 }}><GrowthChart curve={curve} benchmarkLabel="NEPSE Index" name="leaders" height={240} /></div>
          <p className="calm-foot">
            <span>The catch-up picks are at {signedPct(s.peerCatchUp?.retPct)}{old ? "" : `, and the model is at ${signedPct(s.balanced?.retPct)}${cash}`}. All after fees and tax.</span>
            {bill && <span>T-bills are short loans to the Nepal government. This one pays {bill.rate.toFixed(2)}% a year before tax, set on {shortDate(bill.rateDate, true)}.{staleRates ? ` New rates were last checked on ${shortDate(bill.checkedAt, true)}, so this may be out of date.` : ""}</span>}
            {old && <span>The model's rules changed on {shortDate(ledger.modelSince, true)}, so its record started again. It is at {signedPct(s.balanced?.retPct)} since then{cash}{bill ? `, against ${tbillPct(ledger.modelTbillRetPct)} in T-bills` : ""}. Under the old rules it was at {signedPct(old.retPct)}{bill ? `, against ${tbillPct(old.tbillRetPct)} in T-bills` : ""}, from {shortDate(old.from, true)}.</span>}
            {days < ENOUGH && <span>{days} trading day{days === 1 ? " is" : "s are"} too few to judge. Which signals work will show here after {ENOUGH}.</span>}
          </p>
          {checks.length > 0 && (
            <div style={{ marginTop: 40 }}>
              <h3 className="calm-title">Which signals worked</h3>
              {checks.map(r => <Line wide key={r.name} name={r.name} text={`Pointed the right way on ${Math.round(r.hitRate)}% of the last ${r.samples} trading days.`} />)}
            </div>
          )}
        </>)}
    </section>
  );
}

export { PaperTrackRecord };
