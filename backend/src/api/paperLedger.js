// Serves the live out-of-sample paper-trading ledger (`paper_ledger.json`),
// stripping internal pendingScores maps to keep the payload light.
import { Router } from "express";
import { loadPaperLedger } from "../services/dataService.js";

const router = Router();

router.get("/", (req, res) => {
  const ledger = loadPaperLedger();
  if (!ledger) {
    return res.json({
      loaded: false,
      inceptionDate: null,
      lastDate: null,
      sessions: 0,
      summary: null,
      rollingFactorIC: {},
      entries: [],
    });
  }
  const pct = eq => +(((eq || 1) - 1) * 100).toFixed(2);
  const p = ledger.portfolios || {};
  res.json({
    loaded: true,
    inceptionDate: ledger.inceptionDate || null,
    lastDate: ledger.lastDate || null,
    updatedAt: ledger.updatedAt || null,
    sessions: ledger.sessions || 0,
    summary: {
      topLeaders: {
        retPct: pct(p.topLeaders?.equity),
        maxDD: p.topLeaders?.maxDD ?? 0,
        txDrag: p.topLeaders?.txDrag ?? 0,
        cgtDrag: p.topLeaders?.cgtDrag ?? 0,
        holdingsCount: Object.keys(p.topLeaders?.positions || {}).length,
      },
      peerCatchUp: {
        retPct: pct(p.peerCatchUp?.equity),
        maxDD: p.peerCatchUp?.maxDD ?? 0,
        txDrag: p.peerCatchUp?.txDrag ?? 0,
        cgtDrag: p.peerCatchUp?.cgtDrag ?? 0,
        holdingsCount: Object.keys(p.peerCatchUp?.positions || {}).length,
      },
      balanced: {
        retPct: pct(p.balanced?.equity),
        maxDD: p.balanced?.maxDD ?? 0,
        txDrag: p.balanced?.txDrag ?? 0,
        cgtDrag: p.balanced?.cgtDrag ?? 0,
        holdingsCount: Object.keys(p.balanced?.positions || {}).length,
      },
      benchmark: {
        retPct: pct(ledger.benchmarkEquity),
      },
    },
    rollingFactorIC: ledger.rollingFactorIC || {},
    entries: ledger.entries || [],
  });
});

export default router;
