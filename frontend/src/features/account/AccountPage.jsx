import { useEffect, useState } from "react";
import { PageHeader } from "../../components/layout/PageHeader.jsx";
import { RegimeMountains } from "../../components/charts/RegimeMountains.jsx";
import accountApi from "../../lib/api/account.js";

// What to say when Google's window did not finish. Closing it is not an error.
const PROBLEMS = {
  "auth/popup-closed-by-user": null,
  "auth/cancelled-popup-request": null,
  "auth/popup-blocked": "Your browser blocked Google's window. Allow pop-ups for this site and try again.",
  "auth/network-request-failed": "Google can't be reached. Check your connection and try again.",
  "auth/unauthorized-domain": "Google sign-in isn't set up for this address yet.",
};

function LogIn({ settings, onLoggedIn }) {
  const [google, setGoogle] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  // Loaded before the click: browsers block a window that opens too long after it.
  useEffect(() => {
    let gone = false;
    import("../../lib/googleSignIn.js")
      .then(m => { m.prepare(settings); if (!gone) setGoogle(m); })
      .catch(() => { if (!gone) setError("Google sign-in didn't load. Please reload the page."); });
    return () => { gone = true; };
  }, [settings]);

  async function logIn() {
    setBusy(true); setError(null);
    try { await onLoggedIn(await accountApi.logIn(await google.signIn())); }
    catch (err) {
      const known = err.code in PROBLEMS;
      setError(known ? PROBLEMS[err.code] : String(err.code).startsWith("auth/") ? "Google sign-in didn't work. Please try again." : err.message);
      setBusy(false);
    }
  }

  return (<>
    <PageHeader title="Welcome back." subtitle="Log in to see your portfolio on any device." />
    <button type="button" className="btn btn-primary btn-lg login-google" disabled={!google || busy} onClick={logIn}>{busy ? "One moment…" : "Continue with Google"}</button>
    <p className="login-message" role="status">{error}</p>
    <p className="note">New here? The same button makes your account. From Google we only keep your email address, and we never see your password.</p>
  </>);
}

function Account({ account, onChange }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const run = async action => {
    setBusy(true); setError(null);
    try { await action(); setAsking(false); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  };
  const { user } = account, n = user.holdings, saved = `${n} stock${n === 1 ? "" : "s"}`;

  return (<>
    <PageHeader title="You're logged in." subtitle={`As ${user.email}. This device remembers you until you log out, or don't visit for 90 days.`} />
    <div className="account">
      <div className="calm-row">
        <span className="calm-name">Saved portfolio</span>
        <span className="calm-text">{n ? (asking ? `Delete ${saved} from your account? You can't undo this.` : `${saved}, on every device where you log in.`) : "Nothing yet. Import a file on the Portfolio page."}</span>
        <span className="calm-end">
          {n > 0 && (asking ? (<>
            <button type="button" className="link" disabled={busy} onClick={() => run(async () => onChange(await accountApi.deleteHoldings()))}>Delete</button>{" "}
            <button type="button" className="link" style={{ marginLeft: 20 }} disabled={busy} onClick={() => setAsking(false)}>Keep</button>
          </>) : <button type="button" className="link" onClick={() => setAsking(true)}>Delete</button>)}
        </span>
      </div>
    </div>
    <p style={{ margin: "24px 0 0" }}>
      <button type="button" className="btn btn-lg" disabled={busy} onClick={() => run(async () => { await accountApi.logOut(); onChange({ ...account, user: null }); })}>Log out</button>
    </p>
    <p className="login-message" role="status">{error}</p>
  </>);
}

function AccountPage({ account, onLoggedIn, onChange, points }) {
  return (
    <div className="account-page">
      <div>{account.user ? <Account account={account} onChange={onChange} /> : <LogIn settings={account.google} onLoggedIn={onLoggedIn} />}</div>
      <div className="bleed account-art" aria-hidden="true"><RegimeMountains points={points} /></div>
    </div>
  );
}

export { AccountPage };
