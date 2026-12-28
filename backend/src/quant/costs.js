// NEPSE transaction cost calculator (broker commission, SEBON fee, NEPSE
// fee, DP charge, and dated resident/institutional CGT — C9).
import { getCgtRates } from "../config/constants.js";

function calcNEPSECost(
  turnover,
  { isSell = false, profitRs = null, longTerm = false, tradeDate = null, investorType = "individual" } = {}
) {
  if (!turnover || turnover <= 0) {
    return {
      broker: 0, sebon: 0, dp: 0, nepse: 0, cgt: 0, total: 0,
      cgtRate: 0, brokerRate: 0, nepseIncludedInBroker: true,
      cgtIncluded: true, cgtNote: null,
    };
  }

  // Tiered broker commission (SEBON circular, effective May 14 2024, min Rs. 10)
  let brokerRate;
  if      (turnover <= 50_000)       brokerRate = 0.0036;
  else if (turnover <= 500_000)      brokerRate = 0.0033;
  else if (turnover <= 2_000_000)    brokerRate = 0.0031;
  else if (turnover <= 10_000_000)   brokerRate = 0.0027;
  else                                brokerRate = 0.0024;

  const broker  = Math.max(10, turnover * brokerRate); // Broker commission (min Rs. 10)
  const sebon   = turnover * 0.00015;                  // SEBON regulatory fee: 0.015%
  // NEPSE takes 20% *out of* the broker commission — it is NOT an additional investor charge.
  const nepse   = broker * 0.20;
  const dp      = 25;                                  // DP charge: flat Rs. 25 per transaction

  // Capital Gain Tax — sellers only, on net profit (C9: dated schedule)
  let cgt = 0, cgtRate = 0;
  const cgtIncluded = !isSell || profitRs !== null;
  const cgtNote = (isSell && profitRs === null)
    ? "CGT not included — cost basis (WACC) unknown"
    : null;

  if (isSell && profitRs !== null && profitRs > 0) {
    const rates = getCgtRates(tradeDate, investorType);
    cgtRate = longTerm ? rates.longTerm : rates.shortTerm;
    cgt     = profitRs * cgtRate;
  }

  const total = broker + sebon + dp + cgt;
  return {
    broker, sebon, dp, nepse, cgt, total,
    cgtRate, brokerRate, nepseIncludedInBroker: true,
    cgtIncluded, cgtNote,
  };
}

export { calcNEPSECost };
