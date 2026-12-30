import { shortDate } from "../../lib/format.js";

// Hover box for charts that draw one or two lines over a percentile band.
// Lists only the lines that matter plus the band as a single row.
//   series: [{ key, label }] · format: number → text
function RangeTooltip({ active, payload, label, series, format }) {
  const row = active && payload?.[0]?.payload;
  if (!row) return null;
  const when = row.date ? shortDate(row.date, true)
    : row.month > 0 ? `In ${row.month} month${row.month === 1 ? "" : "s"}`
    : row.day != null ? `Day ${row.day}` : label;
  const hasRange = Number.isFinite(row.p10) && Number.isFinite(row.p90);
  return (
    <div className="range-tip">
      <div className="secondary">{when}</div>
      {series.filter(s => Number.isFinite(row[s.key])).map(s => (
        <div key={s.key} className="range-tip-row"><span>{s.label}</span><strong>{format(row[s.key])}</strong></div>
      ))}
      {hasRange && <div className="range-tip-row secondary"><span>Typical range</span><span>{format(row.p10)} to {format(row.p90)}</span></div>}
    </div>
  );
}

export { RangeTooltip };
