// Scores an IPO/FPO listing (0-100) by blending sector-peer signal
// strength, current market regime, subscription-window timing, and issue
// type. Moved verbatim from src/App.jsx.

function normalizeIpoStatus(raw) {
  const clean = String(raw || "").replace(/<[^>]*>/g, "").trim().toLowerCase();
  if (clean.includes("open")) return "open";
  if (clean.includes("upcoming")) return "upcoming";
  if (clean.includes("approved")) return "approved";
  if (clean.includes("allotment")) return "allotment";
  if (clean.includes("closed")) return "closed";
  return "unknown";
}

function normalizeIpoType(raw) {
  const clean = String(raw || "").replace(/<[^>]*>/g, "").trim().toLowerCase();
  if (clean.includes("fpo")) return "fpo";
  if (clean.includes("right")) return "rights";
  if (clean.includes("debenture")) return "debenture";
  if (clean.includes("mutual")) return "mutual fund";
  if (clean.includes("ordinary") || clean.includes("ipo") || clean.includes("public")) return "ipo";
  return clean;
}

function scoreIPO(ipo, result) {
  // 1. Sector alignment (0–40): average signal of same-sector listed stocks
  let sectorScore = 20; // neutral default
  if (result?.signalData) {
    const sector = (ipo.sector || ipo.sector_name || ipo.category || "").trim().toLowerCase();
    const peers = sector
      ? result.signalData.filter(d => String(d.sector || "").trim().toLowerCase() === sector)
      : [];
    if (peers.length > 0) {
      const avg = peers.reduce((s, d) => s + d.signal, 0) / peers.length;
      sectorScore = Math.round(Math.max(0, Math.min(40, (avg + 1) * 20)));
    }
  }

  // 2. Market regime (0–30)
  const regimeScores = { calm: 30, fragmented: 22, stress: 12, crisis: 4 };
  const regScore = regimeScores[result?.lastRegime || "calm"] ?? 20;

  // 3. Status / timing (0–20)
  const statusScores = { open: 20, allotment: 8, upcoming: 14, approved: 14, closed: 0 };
  const statusKey = normalizeIpoStatus(ipo.status);
  const statScore = statusScores[statusKey] ?? 10;

  // 4. Type (0–10): IPO/Ordinary=10, FPO=8, Debenture=6, Rights=5, Mutual Fund=4
  const typeScores = { ipo: 10, fpo: 8, rights: 5, debenture: 6, "mutual fund": 4 };
  const typeKey = normalizeIpoType(ipo.type);
  const typeScore = typeScores[typeKey] ?? 5;

  const total = sectorScore + regScore + statScore + typeScore;
  return { total, sectorScore, regScore, statScore, typeScore, max: 100 };
}

export { scoreIPO, normalizeIpoStatus };
