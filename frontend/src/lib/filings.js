// Turns the extracted filings into one short sentence each, most important to
// the ranking first. Uses only the fields the extractor read.
const pct = v => `${+Number(v).toFixed(2)}%`;
const suspended = f => /suspend/i.test(f.title || f.summary || "");
const released = f => /transactions? released/i.test(f.title || f.summary || "");

// "Notice about X - Some Company Limited (ABC)" becomes "Notice about X".
const withoutCompany = t => String(t || "").replace(/\s+-\s+[^()]*\([A-Z0-9]+\)\s*$/, "").replace(/[.\s]+$/, "");

function sentence(f, resumed) {
  switch (f.catalyst_type) {
    case "bonus_share": return f.bonus_pct ? `${pct(f.bonus_pct)} bonus shares.` : "Announced bonus shares.";
    case "dividend": return f.cash_div_pct ? `${pct(f.cash_div_pct)} cash dividend.` : "Declared a dividend.";
    case "right_share_dilution": return `${f.right_share_ratio ? `${pct(f.right_share_ratio * 100)} right shares` : "Right shares"}, which dilute existing holders.`;
    case "lockin_expiry": return "Locked shares can soon be sold.";
    case "financial_report": return "Published financial results.";
    case "agm": return "Held or called its yearly meeting.";
    case "red_flag": if (suspended(f)) return resumed ? "Trading was suspended, and has since resumed." : "Trading is suspended.";
  }
  return `${withoutCompany(f.title || f.summary)}.`;
}

// `list` comes newest first.
function describeFilings(list) {
  const seen = new Set();
  return list.filter(f => f.tickers?.length).map((f, i) => {
    const ticker = f.tickers[0];
    const resumed = suspended(f) && list.slice(0, i).some(o => o.tickers?.includes(ticker) && released(o));
    return { key: f.id || `${ticker}-${i}`, ticker, type: f.catalyst_type, score: resumed ? 0 : Math.abs(f.catalyst_score || 0), text: sentence(f, resumed), full: f.summary || f.title };
  }).filter(f => {
    const id = `${f.ticker}|${f.text}`;
    return seen.has(id) ? false : seen.add(id);
  }).sort((a, b) => b.score - a.score);
}

export { describeFilings };
