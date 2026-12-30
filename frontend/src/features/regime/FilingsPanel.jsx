import { useState, useEffect, useCallback, useMemo } from "react";
import { K } from "../../components/common/theme.js";
import { shortDate, safeUrl } from "../../lib/format.js";
import { describeFilings } from "../../lib/filings.js";
import filingsApi from "../../lib/api/filings.js";

const SHOWN = 5;
const FILTERS = [
  { id: "all", label: "All filings", types: null },
  { id: "dividends", label: "Dividends", types: ["dividend", "bonus_share"] },
  { id: "risk", label: "Risks", types: ["right_share_dilution", "lockin_expiry", "red_flag"] },
  { id: "reports", label: "Reports", types: ["financial_report", "agm"] },
];

// What the central bank's policy and the companies' own filings mean for the
// model: one line each. The full text is on the stock page.
function FilingsPanel({ onSelectTicker, onRefreshed }) {
  const [data, setData] = useState(null);
  const [filter, setFilter] = useState("all");
  const [all, setAll] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [err, setErr] = useState(null);

  const load = useCallback(() => {
    filingsApi.getFilings()
      .then(res => { setData(res); setErr(null); })
      .catch(e => setErr(e.message));
  }, []);

  useEffect(() => { load(); }, [load]);

  const onRefresh = async () => {
    setRefreshing(true);
    setErr(null);
    try {
      await filingsApi.refresh();
      load();
      await onRefreshed?.();
    } catch (e) {
      setErr(e.message);
    } finally {
      setRefreshing(false);
    }
  };

  const nrb = data?.nrbMacro;
  const reviewUrl = safeUrl(nrb?.source_url);
  const filings = useMemo(() => describeFilings(data?.allCatalysts || data?.recentCatalysts || []), [data]);
  const types = FILTERS.find(f => f.id === filter).types;
  const rows = types ? filings.filter(f => types.includes(f.type)) : filings;
  const readOn = data?.extracted_at ? shortDate(data.extracted_at, true) : null;

  return (<>
    <section className="calm-section">
      <h2 className="calm-title">{nrb ? `NRB policy is ${nrb.stance}.` : "NRB policy hasn't been read yet."}</h2>
      <p className="calm-about" style={{ marginBottom: 0 }}>
        {nrb ? `On its own, it lets the model invest up to ${Math.round(nrb.macro_exposure_scale * 100)}%.` : "Refresh the filings below to read it."}
        {reviewUrl && <> <a className="link" href={reviewUrl} target="_blank" rel="noopener noreferrer">Read the review</a></>}
      </p>
    </section>

    <section className="calm-section" aria-label="Company filings">
      <div className="tabs calm-tabs" role="tablist" aria-label="Company filings">
        {FILTERS.map(f => (
          <button key={f.id} type="button" role="tab" aria-selected={filter === f.id} className={`tab-item${filter === f.id ? " active" : ""}`}
            onClick={() => { setFilter(f.id); setAll(false); }}>{f.label}</button>
        ))}
      </div>
      <p className="calm-about">{rows.length ? "The ones that move the ranking most come first." : data ? "No filings of this kind." : err ? "" : "Loading the filings…"}</p>
      <div className="calm-list">
        {(all ? rows : rows.slice(0, SHOWN)).map(f => (
          <button type="button" key={f.key} className="calm-row" title={f.full} onClick={() => onSelectTicker?.(f.ticker)}>
            <span className="calm-name">{f.ticker}</span>
            <span className="calm-text">{f.text}</span>
          </button>
        ))}
      </div>
      {err && <p className="calm-about" role="alert" style={{ color: K.negative }}>{err}</p>}
      <p className="calm-foot">
        {rows.length > SHOWN && <button type="button" className="link" onClick={() => setAll(a => !a)}>{all ? "Show fewer" : `Show ${rows.length - SHOWN} more`}</button>}
        <button type="button" className="link" onClick={onRefresh} disabled={refreshing}>{refreshing ? "Reading new filings…" : "Refresh filings"}</button>
        {readOn && <span className="muted">Read on {readOn}</span>}
      </p>
    </section>
  </>);
}

export { FilingsPanel };
