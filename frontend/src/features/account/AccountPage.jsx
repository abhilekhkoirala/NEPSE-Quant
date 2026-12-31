import { useEffect, useRef, useState } from "react";
import { PageHeader } from "../../components/layout/PageHeader.jsx";
import { RegimeMountains } from "../../components/charts/RegimeMountains.jsx";
import accountApi from "../../lib/api/account.js";

const CODE_LENGTH = 6;

// Two steps on one page: the email, then the 6-digit code that was sent to it.
// Nobody has to leave the page, and there is no password.
function LogIn({ onLoggedIn }) {
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [note, setNote] = useState(null);
  const codeRef = useRef(null);
  useEffect(() => { if (sentTo) codeRef.current?.focus(); }, [sentTo]);

  async function send(address) {
    setBusy(true); setError(null); setNote(null);
    try {
      await accountApi.sendCode(address);
      setCode("");
      if (sentTo) setNote("A new code is on its way. Only the newest one works.");
      setSentTo(address);
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  async function check(value) {
    setBusy(true); setError(null); setNote(null);
    try { onLoggedIn(await accountApi.logIn(value)); }
    catch (err) {
      setError(err.message); setCode(""); setBusy(false);
      requestAnimationFrame(() => codeRef.current?.focus());
    }
  }

  function typeCode(e) {
    const value = e.target.value.replace(/\D/g, "").slice(0, CODE_LENGTH);
    setCode(value);
    if (value.length === CODE_LENGTH && !busy) check(value);
  }

  return (<>
    {!sentTo ? (<>
      <PageHeader title="Welcome back." subtitle="Log in to see your portfolio on any device." />
      <form className="login" onSubmit={e => { e.preventDefault(); if (email.trim() && !busy) send(email.trim()); }}>
        <input type="email" name="email" autoComplete="email" aria-label="Your email" placeholder="you@example.com" required value={email} onChange={e => setEmail(e.target.value)} />
        <button type="submit" className="btn btn-primary btn-lg" disabled={busy || !email.trim()}>{busy ? "Sending…" : "Email me a code"}</button>
      </form>
    </>) : (<>
      <PageHeader title="Check your email." subtitle={`Enter the 6-digit code we sent to ${sentTo}. It works for 15 minutes.`} />
      <form className="login" onSubmit={e => { e.preventDefault(); if (code.length === CODE_LENGTH && !busy) check(code); }}>
        <input ref={codeRef} className="login-code" name="code" inputMode="numeric" autoComplete="one-time-code" aria-label="6-digit code" placeholder="000000" value={code} onChange={typeCode} readOnly={busy} />
      </form>
      <p className="calm-foot">
        <button type="button" className="link" disabled={busy} onClick={() => send(sentTo)}>Send a new code</button>
        <button type="button" className="link" disabled={busy} onClick={() => { setSentTo(null); setCode(""); setError(null); setNote(null); }}>Use a different email</button>
      </p>
    </>)}
    <p className="login-message" role="status">{error || note || (busy && sentTo ? "One moment…" : "")}</p>
    {!sentTo && <p className="note">New here? The same step makes your account. We only use your email to log you in.</p>}
  </>);
}

function Account({ user, onChange }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const run = async action => {
    setBusy(true); setError(null);
    try { await action(); setAsking(false); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  };
  const n = user.holdings, saved = `${n} stock${n === 1 ? "" : "s"}`;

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
      <button type="button" className="btn btn-lg" disabled={busy} onClick={() => run(async () => { await accountApi.logOut(); onChange({ available: true, user: null }); })}>Log out</button>
    </p>
    <p className="login-message" role="status">{error}</p>
  </>);
}

function AccountPage({ account, onLoggedIn, onChange, points }) {
  return (
    <div className="account-page">
      <div>{account.user ? <Account user={account.user} onChange={onChange} /> : <LogIn onLoggedIn={onLoggedIn} />}</div>
      <div className="bleed account-art" aria-hidden="true"><RegimeMountains points={points} /></div>
    </div>
  );
}

export { AccountPage };
