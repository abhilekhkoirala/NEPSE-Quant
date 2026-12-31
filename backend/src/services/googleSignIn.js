// Checks the proof of a Google sign-in (a Firebase ID token) without any package:
// it must be signed by Google, made for this project, fresh, and carry a
// verified email. The browser's own word for who someone is never counts.
import { X509Certificate, verify as verifySignature } from "crypto";
import { existsSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const CONFIG_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "firebase-applet-config.json");
const KEYS_URL = "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";
const CLOCK_SKEW = 60, MAX_SIGN_IN_AGE = 10 * 60; // seconds

// The public settings Firebase gives a web app, from the file above or from
// FIREBASE_APPLET_CONFIG. None of them is a secret. Null when not set up.
function signInConfig(env = process.env, file = CONFIG_FILE) {
  let raw = env.FIREBASE_APPLET_CONFIG;
  try {
    if (!raw && existsSync(file)) raw = readFileSync(file, "utf8");
    if (!raw) return null;
    const c = JSON.parse(raw);
    if (!c.apiKey || !c.projectId) throw new Error("apiKey or projectId is missing");
    return {
      web: { apiKey: c.apiKey, projectId: c.projectId, appId: c.appId, authDomain: c.authDomain || `${c.projectId}.firebaseapp.com` },
      database: env.FIRESTORE_DATABASE || c.firestoreDatabaseId || "(default)",
    };
  } catch (err) {
    console.error("[login] The Firebase settings can't be read, so login stays hidden:", err.message);
    return null;
  }
}

function createVerifier(projectId, fetchImpl = (...a) => fetch(...a)) {
  let keys = null, until = 0;
  async function keyFor(kid) {
    if (!keys || Date.now() >= until) {
      const res = await fetchImpl(KEYS_URL, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`Google's keys answered ${res.status}`);
      const certs = await res.json();
      const age = Number(/max-age=(\d+)/.exec(res.headers.get("cache-control") || "")?.[1]) || 300;
      keys = new Map(Object.entries(certs).map(([id, pem]) => [id, new X509Certificate(pem).publicKey]));
      until = Date.now() + age * 1000;
    }
    return keys.get(kid);
  }

  // Returns { uid, email }, or null for a token that must not be trusted.
  return async function verify(token) {
    if (typeof token !== "string" || token.length > 8192) return null;
    const parts = token.split(".");
    if (parts.length !== 3 || !parts.every(p => /^[\w-]+$/.test(p))) return null;
    let head, claims;
    try { [head, claims] = parts.slice(0, 2).map(p => JSON.parse(Buffer.from(p, "base64url").toString("utf8"))); }
    catch { return null; }
    if (head?.alg !== "RS256" || typeof head.kid !== "string" || !claims) return null;
    const key = await keyFor(head.kid);
    if (!key || !verifySignature("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], "base64url"))) return null;

    const now = Date.now() / 1000, past = t => Number.isFinite(t) && t <= now + CLOCK_SKEW;
    const ok = claims.aud === projectId
      && claims.iss === `https://securetoken.google.com/${projectId}`
      && Number.isFinite(claims.exp) && claims.exp > now
      && past(claims.iat) && past(claims.auth_time) && now - claims.auth_time < MAX_SIGN_IN_AGE
      && typeof claims.sub === "string" && /^[A-Za-z0-9]{1,128}$/.test(claims.sub)
      && claims.email_verified === true && typeof claims.email === "string" && claims.email
      && claims.firebase?.sign_in_provider === "google.com";
    return ok ? { uid: claims.sub, email: claims.email.toLowerCase() } : null;
  };
}

export { signInConfig, createVerifier };
