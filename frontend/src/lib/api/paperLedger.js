import { get } from "./client.js";

const paperLedgerApi = {
  getLedger: () => get("/api/paper-ledger"),
};

export default paperLedgerApi;
