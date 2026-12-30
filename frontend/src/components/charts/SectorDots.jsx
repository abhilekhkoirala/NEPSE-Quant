const FULL = 0.45; // correlation drawn as a full-size dot

// How alike each pair of sectors moves, as a staircase of dots. A bigger dot is
// more alike. Each name ends its own row and sits on top of its own column.
function SectorDots({ rows }) {
  const level = v => Math.min(1, Math.max(0, v) / FULL);
  const describe = (row, cell) => row.name === cell.name
    ? `${row.name}, compared with each other: ${cell.value.toFixed(2)}`
    : `${row.name} and ${cell.name.toLowerCase()}: ${cell.value.toFixed(2)}`;
  return (
    <ul className="sector-dots" aria-label="How alike the sectors move, from 0 to 1">
      {rows.map(row => (
        <li key={row.name}>
          {row.cells.map(c => (
            <span key={c.name} role="img" className="sector-dot" title={describe(row, c)} aria-label={describe(row, c)}>
              <span style={{ width: `${Math.max(8, 92 * Math.sqrt(level(c.value)))}%`, opacity: 0.3 + 0.7 * level(c.value) }} />
            </span>
          ))}
          <span className="sector-name"><span className="wide-only">{row.name}</span><span className="phone-only">{row.short}</span></span>
        </li>
      ))}
    </ul>
  );
}

export { SectorDots };
