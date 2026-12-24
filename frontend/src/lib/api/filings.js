import { get, post } from "./client.js";

const filingsApi = {
  getFilings: () => get("/api/filings"),
  refresh: () => post("/api/filings/refresh", {}),
};

export default filingsApi;
