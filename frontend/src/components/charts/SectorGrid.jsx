const FULL = 0.45; // correlation drawn at full brightness

// How alike each pair of sectors moves. Brighter is more alike. Phones get one
// bar per sector instead, because the squares would be too small to read.
function SectorGrid({ rows }) {
  const level = v => Math.min(1, Math.max(0, v) / FULL);
  return (<>
    <div className="sector-grid wide-only" style={{ "--n": rows.length }} role="table" aria-label="How alike the sectors move, from 0 to 1">
      {rows.map(row => (
        <div key={row.name} role="row" className="sector-row">
          <span role="rowheader">{row.name}</span>
          {row.cells.map(c => (
            <span key={c.name} role="cell" className="mono sector-cell" title={`${row.name} and ${c.name.toLowerCase()}: ${c.value.toFixed(2)}`}
              style={{ background: `rgba(238, 240, 243, ${(0.05 + 0.85 * level(c.value)).toFixed(2)})`, color: level(c.value) > 0.52 ? "var(--bg)" : "var(--text)" }}>
              {c.value.toFixed(2)}
            </span>
          ))}
        </div>
      ))}
      <div className="sector-row sector-foot" aria-hidden="true"><span />{rows.map(r => <span key={r.name}>{r.name}</span>)}</div>
    </div>
    <div className="phone-only">
      {[...rows].sort((a, b) => b.inside - a.inside).map(r => (
        <div key={r.name} className="row"><span>{r.name}</span><span className="bar"><span style={{ width: `${level(r.inside) * 100}%` }} /></span><span className="mono">{r.inside.toFixed(2)}</span></div>
      ))}
    </div>
  </>);
}

export { SectorGrid };
