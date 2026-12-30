import { get } from "./client.js";
const signalsApi = {
  getSignals: () => get("/api/signals"),
  getSignal: ticker => get(`/api/signals/${encodeURIComponent(ticker)}`),
  getPicks: () => get("/api/signals/picks"),
  getTearsheet: ticker => get(`/api/signals/${encodeURIComponent(ticker)}/tearsheet`),
};
export default signalsApi;
