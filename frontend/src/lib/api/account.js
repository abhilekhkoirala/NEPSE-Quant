import { get, post } from "./client.js";
const accountApi = {
  get: () => get("/api/account"),
  logIn: idToken => post("/api/account/login", { idToken }),
  logOut: () => post("/api/account/logout", {}),
  deleteHoldings: () => post("/api/account/delete-holdings", {}),
};
export default accountApi;
