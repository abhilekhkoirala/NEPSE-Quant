import { get, post } from "./client.js";
const accountApi = {
  get: () => get("/api/account"),
  sendCode: email => post("/api/account/code", { email }),
  logIn: code => post("/api/account/login", { code }),
  logOut: () => post("/api/account/logout", {}),
  deleteHoldings: () => post("/api/account/delete-holdings", {}),
};
export default accountApi;
