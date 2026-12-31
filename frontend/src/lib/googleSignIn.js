// Google's sign-in window. It only proves who someone is to our server, which then
// keeps them logged in with its own cookie, so nothing is stored in the browser.
import { initializeApp } from "firebase/app";
import { GoogleAuthProvider, browserPopupRedirectResolver, inMemoryPersistence, initializeAuth, signInWithPopup, signOut } from "firebase/auth";

let auth = null;
function prepare(settings) {
  auth ??= initializeAuth(initializeApp(settings), { persistence: inMemoryPersistence, popupRedirectResolver: browserPopupRedirectResolver });
}

async function signIn() {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  const { user } = await signInWithPopup(auth, provider);
  const idToken = await user.getIdToken();
  signOut(auth).catch(() => {});
  return idToken;
}

export { prepare, signIn };
