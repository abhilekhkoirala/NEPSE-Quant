// Where accounts live. On Cloud Run this is Cloud Firestore, reached over its REST
// API with the service's own identity, so there is no key to store. Tests and
// local development use memory. Both offer the same three calls:
//   get(collection, id)            -> { data, version } or null
//   set(collection, id, data, opt) -> true, or false when opt.version is out of date
//   remove(collection, id)
// opt.version: undefined writes always, null only creates, otherwise only
// replaces that exact version. opt.expiresAt (ms) is stored as a timestamp, so a
// Firestore expiry policy can clean up old documents.
const METADATA = "http://metadata.google.internal/computeMetadata/v1";
const TIMEOUT_MS = 10_000;

function createMemoryStore() {
  const docs = new Map();
  let versions = 0;
  const key = (c, id) => `${c}/${id}`;
  return {
    async get(c, id) {
      const d = docs.get(key(c, id));
      return d ? { data: JSON.parse(d.json), version: d.version } : null;
    },
    async set(c, id, data, { version } = {}) {
      const d = docs.get(key(c, id));
      if (version !== undefined && (d?.version ?? null) !== version) return false;
      docs.set(key(c, id), { json: JSON.stringify(data), version: String(++versions) });
      return true;
    },
    async remove(c, id) { docs.delete(key(c, id)); },
  };
}

function createFirestoreStore({ fetchImpl = (...a) => fetch(...a), database = process.env.FIRESTORE_DATABASE || "(default)" } = {}) {
  let token = null, project = null;

  async function metadata(path) {
    const res = await fetchImpl(`${METADATA}/${path}`, { headers: { "Metadata-Flavor": "Google" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`Metadata server answered ${res.status}`);
    return res;
  }

  async function call(method, path, { query = "", body } = {}) {
    if (!project) project = process.env.GOOGLE_CLOUD_PROJECT || (await (await metadata("project/project-id")).text()).trim();
    if (!token || token.until < Date.now()) {
      const t = await (await metadata("instance/service-accounts/default/token")).json();
      token = { value: t.access_token, until: Date.now() + (t.expires_in - 120) * 1000 };
    }
    const url = `https://firestore.googleapis.com/v1/projects/${project}/databases/${database}/documents/${path}${query}`;
    const res = await fetchImpl(url, {
      method,
      headers: { Authorization: `Bearer ${token.value}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok) return { json };
    const status = json.error?.status || "", message = json.error?.message || `HTTP ${res.status}`;
    // A missing database is also "not found", but it is a setup problem.
    if (status === "NOT_FOUND" && !/database/i.test(message)) return { missing: true };
    if (status === "FAILED_PRECONDITION" && !/database|api/i.test(message)) return { conflict: true };
    if (status === "ALREADY_EXISTS") return { conflict: true };
    throw new Error(`Firestore ${method} failed: ${message}`);
  }

  return {
    async get(c, id) {
      const { json, missing } = await call("GET", `${c}/${id}`);
      return missing ? null : { data: JSON.parse(json.fields.json.stringValue), version: json.updateTime };
    },
    async set(c, id, data, { version, expiresAt } = {}) {
      const query = version === undefined ? ""
        : version === null ? "?currentDocument.exists=false"
          : `?currentDocument.updateTime=${encodeURIComponent(version)}`;
      const fields = { json: { stringValue: JSON.stringify(data) } };
      if (expiresAt) fields.expiresAt = { timestampValue: new Date(expiresAt).toISOString() };
      const { missing, conflict } = await call("PATCH", `${c}/${id}`, { query, body: { fields } });
      return !missing && !conflict;
    },
    async remove(c, id) { await call("DELETE", `${c}/${id}`); },
  };
}

export { createMemoryStore, createFirestoreStore };
