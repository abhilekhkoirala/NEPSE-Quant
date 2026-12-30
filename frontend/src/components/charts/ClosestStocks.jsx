// The stocks that move most like this one, drawn around it. Distance shows
// only how alike they move; the direction means nothing.
// closest: [{ ticker, corr, rank, sector }], most alike first.
function ClosestStocks({ ticker, closest, onSelectTicker }) {
  const best = closest[0].corr, span = best - closest[closest.length - 1].corr || 1;
  const spots = closest.map((p, i) => {
    const angle = i * 2.4 - 0.9, r = 0.46 + 0.54 * ((best - p.corr) / span);
    return { ...p, x: Math.cos(angle) * r, y: Math.sin(angle) * r };
  });
  return (
    <div className="orbit">
      <svg aria-hidden="true" viewBox="-1.1 -1.1 2.2 2.2">
        {[0.6, 0.8, 1].map(r => <circle key={r} r={r} fill="none" stroke="var(--border)" vectorEffect="non-scaling-stroke" />)}
        {spots.map(p => <path key={p.ticker} d={`M0 0L${p.x} ${p.y}`} stroke="var(--text)" strokeOpacity="0.25" vectorEffect="non-scaling-stroke" />)}
      </svg>
      <span className="orbit-centre">{ticker}</span>
      {spots.map(p => (
        <button key={p.ticker} type="button" className="orbit-stock" style={{ "--x": p.x, "--y": p.y }}
          aria-label={`${p.ticker}, ${p.sector}, ranked ${p.rank}`} title={`${p.sector}, ranked ${p.rank}`} onClick={() => onSelectTicker?.(p.ticker)}>
          <span>{p.ticker}</span><i />
        </button>
      ))}
    </div>
  );
}

export { ClosestStocks };
