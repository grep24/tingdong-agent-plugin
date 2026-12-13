import { E2EE_ALGORITHM, generateX25519KeyPair, openEnvelope, publicKeyFingerprint } from './crypto.mjs';
import { DEFAULT_ENDPOINT, REQUEST_TIMEOUT_MS } from './store.mjs';

/** The only origin tokens are ever sent to, unless TINGDONG_AGENT_DEV_ENDPOINT names another one. */
export const PINNED_ORIGIN = DEFAULT_ENDPOINT;
export const DEV_ENDPOINT_ENV = 'TINGDONG_AGENT_DEV_ENDPOINT';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

// RFC 8628 §3.2 / §3.5 polling parameters.
export const DEFAULT_POLL_INTERVAL_SEC = 5;
export const MIN_POLL_INTERVAL_SEC = 1;
export const SLOW_DOWN_STEP_SEC = 5;
const MAX_BACKOFF_SEC = 60;
const MAX_INBOX_PAGES = 20;
const MAX_ACK_IDS = 100;
const ITEM_ID = /^[A-Za-z0-9_-]{8,64}$/;

function parseOrigin(value, label) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    throw new Error(`${label} is not a valid URL: ${String(value)}`);
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== '/')) {
    throw new Error(`${label} must be an origin only (scheme://host[:port]), got ${String(value)}`);
  }
  return url;
}

/** The development origin from TINGDONG_AGENT_DEV_ENDPOINT, or null. https is required unless the host is loopback. */
export function devEndpointOrigin(env = process.env) {
  const raw = env[DEV_ENDPOINT_ENV];
  if (!raw) return null;
  const url = parseOrigin(raw, DEV_ENDPOINT_ENV);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new Error(`${DEV_ENDPOINT_ENV} must use https (http is allowed only for 127.0.0.1, localhost or [::1])`);
  }
  return url.origin;
}

/**
 * Returns the origin to talk to. Accepts only https://mcp.tingdong.app, or the origin named by
 * TINGDONG_AGENT_DEV_ENDPOINT. Anything else throws, so no token is ever sent to an unknown host.
 */
export function resolveEndpoint(value, { env = process.env } = {}) {
  if (value === undefined || value === null) return PINNED_ORIGIN;
  if (typeof value !== 'string' || value === '') {
    throw new Error('--endpoint needs a URL');
  }
  const url = parseOrigin(value, 'Endpoint');
  if (url.origin === PINNED_ORIGIN) return PINNED_ORIGIN;
  const dev = devEndpointOrigin(env);
  if (dev && url.origin === dev) return dev;
  throw new Error(`Refusing endpoint ${url.origin}: tingdong-agent only talks to ${PINNED_ORIGIN}.`);
}

/** Kept for API compatibility: validates like resolveEndpoint. */
export function normalizeEndpoint(endpoint) {
  return resolveEndpoint(endpoint === undefined ? undefined : String(endpoint).replace(/\/+$/, ''));
}

/** The endpoint of stored credentials, validated on every load. */
export function storedEndpoint(creds, { env = process.env } = {}) {
  if (!creds || creds.endpoint === undefined || creds.endpoint === null) return PINNED_ORIGIN;
  try {
    return resolveEndpoint(String(creds.endpoint).replace(/\/+$/, ''), { env });
  } catch {
    throw new Error(`Stored credentials point at ${String(creds.endpoint)}, which is not ${PINNED_ORIGIN}. Refusing to use them; run \`tingdong-agent connect\` again.`);
  }
}

/** The URL to show the user: the server's verification URI only when it is on the endpoint's own origin. */
export function verificationUriFor(auth, base) {
  for (const candidate of [auth?.verification_uri_complete, auth?.verification_uri]) {
    if (typeof candidate !== 'string' || !candidate) continue;
    try {
      const url = new URL(candidate);
      if (url.origin === base && !url.username && !url.password) return url.href;
    } catch {
      // ignore malformed
    }
  }
  return `${base}/device`;
}

function withTimeout(init = {}) {
  return { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readJsonSafe(res) {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return { raw: text };
  }
}

export async function startDeviceAuth({
  endpoint,
  clientName = 'Tingdong Agent',
  scope = 'memories:read',
  fetchImpl = globalThis.fetch,
} = {}) {
  const base = resolveEndpoint(endpoint);
  const body = new URLSearchParams({
    client_name: clientName,
    scope,
  });
  const res = await fetchImpl(`${base}/oauth/device_authorization`, withTimeout({
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: body.toString(),
  }));
  const data = await readJsonSafe(res);
  if (!res.ok) {
    throw new Error(`Device authorization failed (${res.status}): ${data.error_description || data.error || data.raw || 'unknown error'}`);
  }
  return data;
}

export async function pollDeviceToken({
  endpoint,
  deviceCode,
  clientId,
  interval = DEFAULT_POLL_INTERVAL_SEC,
  expiresIn = 600,
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  onPoll,
  // Internal, for tests only: lowers the RFC 8628 floor of 1 s.
  minIntervalSec = MIN_POLL_INTERVAL_SEC,
  now = Date.now,
} = {}) {
  const base = resolveEndpoint(endpoint);
  const deadline = now() + Number(expiresIn) * 1000;
  const requested = Number(interval);
  let waitSec = Math.max(minIntervalSec, Number.isFinite(requested) && requested > 0 ? requested : DEFAULT_POLL_INTERVAL_SEC);
  let failures = 0;

  while (now() < deadline) {
    const backoffSec = failures > 0 ? Math.min(MAX_BACKOFF_SEC, waitSec * 2 ** failures) : waitSec;
    await sleep(backoffSec * 1000);
    if (now() >= deadline) break;
    if (onPoll) onPoll();
    const form = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: deviceCode,
    });
    if (clientId) form.set('client_id', clientId);
    let res;
    let data;
    try {
      res = await fetchImpl(`${base}/token`, withTimeout({
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: form.toString(),
      }));
      data = await readJsonSafe(res);
    } catch {
      // Network error or timeout: back off and retry until the code expires (RFC 8628 §3.5).
      failures += 1;
      continue;
    }
    if (res.status >= 500) {
      failures += 1;
      continue;
    }
    failures = 0;
    if (res.ok && data.access_token) {
      return data;
    }
    const errCode = data.error;
    if (errCode === 'authorization_pending') {
      continue;
    }
    if (errCode === 'slow_down') {
      waitSec += SLOW_DOWN_STEP_SEC;
      continue;
    }
    if (errCode === 'access_denied') {
      throw new Error('Authorization denied on iPhone or iPad.');
    }
    if (errCode === 'expired_token') {
      throw new Error('Device code expired before approval. Run `tingdong-agent connect` again.');
    }
    throw new Error(`Token exchange failed (${res.status}): ${data.error_description || errCode || data.raw || 'unknown error'}`);
  }
  throw new Error('Device code expired before approval. Run `tingdong-agent connect` again.');
}

export async function connectWithDeviceFlow({
  store,
  endpoint,
  clientName = 'Tingdong Agent',
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  onPrompt,
  minIntervalSec,
} = {}) {
  const base = resolveEndpoint(endpoint);
  const auth = await startDeviceAuth({ endpoint: base, clientName, fetchImpl });
  if (typeof auth.device_code !== 'string' || !auth.device_code || typeof auth.user_code !== 'string' || !auth.user_code) {
    throw new Error('Device authorization response is missing device_code or user_code; nothing was saved.');
  }
  if (onPrompt) onPrompt(auth, { verificationUri: verificationUriFor(auth, base) });
  const token = await pollDeviceToken({
    endpoint: base,
    deviceCode: auth.device_code,
    clientId: auth.client_id,
    interval: auth.interval ?? DEFAULT_POLL_INTERVAL_SEC,
    expiresIn: auth.expires_in ?? 600,
    fetchImpl,
    sleep,
    ...(minIntervalSec !== undefined ? { minIntervalSec } : {}),
  });

  const now = Date.now();
  // A new connection is a new grant on the server, and the token response does not say which account approved it,
  // so nothing from the previous record (tokens, client id, inbox key) is carried over.
  const record = {
    endpoint: base,
    client_id: token.client_id || auth.client_id || null,
    client_name: clientName,
    access_token: token.access_token,
    refresh_token: token.refresh_token || null,
    token_type: token.token_type || 'Bearer',
    expires_at: token.expires_in ? now + Number(token.expires_in) * 1000 : null,
    updated_at: new Date(now).toISOString(),
  };
  let e2eeDropped = false;
  await store.withLock(async () => {
    let previous = null;
    try {
      previous = store.read();
    } catch {
      previous = null; // corrupt file: connect replaces it
    }
    e2eeDropped = Boolean(previous?.e2ee);
    store.write(record);
  });
  return { auth, credentials: record, e2ee_dropped: e2eeDropped };
}

async function refreshBody({ store, staleAccessToken, fetchImpl }) {
  const current = store.read();
  if (!current || !current.refresh_token) {
    throw new Error('Not connected or missing refresh_token. Run `tingdong-agent connect`.');
  }
  // Another process already rotated the tokens while we waited for the lock.
  if (staleAccessToken && current.access_token && current.access_token !== staleAccessToken) {
    return current;
  }

  const base = storedEndpoint(current);
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: current.refresh_token,
  });
  if (current.client_id) form.set('client_id', current.client_id);

  const res = await fetchImpl(`${base}/token`, withTimeout({
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
  }));
  const data = await readJsonSafe(res);
  if (!res.ok || !data.access_token) {
    throw new Error(`Token refresh failed (${res.status}): ${data.error_description || data.error || data.raw || 'unknown error'}`);
  }

  const now = Date.now();
  const updated = {
    ...current,
    access_token: data.access_token,
    refresh_token: data.refresh_token || current.refresh_token,
    expires_at: data.expires_in ? now + Number(data.expires_in) * 1000 : null,
    updated_at: new Date(now).toISOString(),
  };
  store.write(updated);
  return updated;
}

export async function refreshTokensLocked({
  store,
  staleAccessToken,
  fetchImpl = globalThis.fetch,
  lockHeld = false,
} = {}) {
  if (lockHeld) return refreshBody({ store, staleAccessToken, fetchImpl });
  return store.withLock(() => refreshBody({ store, staleAccessToken, fetchImpl }));
}

/** Reads credentials and validates the stored endpoint; throws a clear message when not connected. */
function loadCredentials(store) {
  const creds = store.read();
  if (!creds || !creds.access_token) {
    throw new Error('Not connected to Tingdong. Run `tingdong-agent connect` first.');
  }
  return { creds, base: storedEndpoint(creds) };
}

async function authedFetch({ store, path, method = 'GET', headers = {}, body, fetchImpl = globalThis.fetch, lockHeld = false }) {
  let { creds, base } = loadCredentials(store);
  const doRequest = (token) => fetchImpl(`${base}${path}`, withTimeout({
    method,
    headers: {
      ...headers,
      authorization: `Bearer ${token}`,
    },
    body,
  }));

  let res = await doRequest(creds.access_token);
  if (res.status === 401 && creds.refresh_token) {
    creds = await refreshTokensLocked({ store, staleAccessToken: creds.access_token, fetchImpl, lockHeld });
    base = storedEndpoint(creds);
    res = await doRequest(creds.access_token);
  }
  return res;
}

function parseMcpResponseBody(contentType, text) {
  if ((contentType || '').includes('text/event-stream')) {
    const events = text.split(/\r?\n\r?\n/);
    let lastJson = null;
    for (const chunk of events) {
      const dataLines = chunk
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim());
      if (!dataLines.length) continue;
      const joined = dataLines.join('\n');
      try {
        lastJson = JSON.parse(joined);
      } catch {
        // Ignore non-JSON SSE keepalives
      }
    }
    if (lastJson) return lastJson;
  }
  return text ? JSON.parse(text) : {};
}

export async function mcpRequest({
  store,
  method,
  params = {},
  id = 1,
  fetchImpl = globalThis.fetch,
} = {}) {
  const payload = { jsonrpc: '2.0', id, method, params };
  const res = await authedFetch({
    store,
    path: '/mcp',
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(payload),
    fetchImpl,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`MCP request ${method} failed (${res.status}): ${text}`);
  }
  const rpc = parseMcpResponseBody(res.headers.get('content-type') || '', text);
  if (rpc.error) {
    throw new Error(`MCP error (${rpc.error.code}): ${rpc.error.message}`);
  }
  return rpc.result;
}

export async function listTools({ store, fetchImpl = globalThis.fetch } = {}) {
  const result = await mcpRequest({ store, method: 'tools/list', params: {}, fetchImpl });
  return result?.tools || [];
}

export async function callTool({ store, name, args = {}, fetchImpl = globalThis.fetch } = {}) {
  return mcpRequest({
    store,
    method: 'tools/call',
    params: { name, arguments: args },
    fetchImpl,
  });
}

export async function registerInboxKey({ store, rotate = false, fetchImpl = globalThis.fetch } = {}) {
  // The whole read-modify-write runs under the credential lock, so two concurrent runs cannot register one key
  // and store another. A token refresh inside it reuses the held lock.
  return store.withLock(async () => {
    const { creds } = loadCredentials(store);
    let e2ee = creds.e2ee;
    if (!e2ee || rotate) {
      e2ee = generateX25519KeyPair();
    }
    const res = await authedFetch({
      store,
      path: '/mcp/inbox/key',
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        public_key: e2ee.publicKeyB64Url,
        alg: e2ee.algorithm || E2EE_ALGORITHM,
        algorithm: e2ee.algorithm || E2EE_ALGORITHM,
      }),
      fetchImpl,
      lockHeld: true,
    });
    const data = await readJsonSafe(res);
    if (!res.ok) {
      throw new Error(`Registering E2EE inbox key failed (${res.status}): ${data.error || data.raw || 'unknown error'}`);
    }
    store.write({
      ...store.read(),
      e2ee,
      updated_at: new Date().toISOString(),
    });
    return {
      registered: true,
      algorithm: e2ee.algorithm,
      public_key: e2ee.publicKeyB64Url,
      fingerprint: publicKeyFingerprint(e2ee.publicKeyB64Url),
      server: data,
    };
  });
}

function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

async function ackIds({ store, ids, fetchImpl }) {
  for (let i = 0; i < ids.length; i += MAX_ACK_IDS) {
    const chunk = ids.slice(i, i + MAX_ACK_IDS);
    const ackRes = await authedFetch({
      store,
      path: '/mcp/inbox/ack',
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ ids: chunk }),
      fetchImpl,
    });
    if (!ackRes.ok) {
      throw new Error(`Acknowledging E2EE inbox items failed (${ackRes.status})`);
    }
  }
}

/**
 * Pulls inbox envelopes and decrypts them locally. One bad envelope never blocks the rest: it is reported in
 * `undecryptable` as { id, error }. With `ack`, decrypted items and undecryptable items (which can never be opened
 * with this key) are both acknowledged, so the server deletes them, and pages are followed while `has_more`.
 * Without `ack`, one page is read and `has_more` says whether more are waiting.
 */
export async function pullInbox({ store, limit = 50, ack = false, fetchImpl = globalThis.fetch } = {}) {
  const { creds } = loadCredentials(store);
  if (!creds?.e2ee?.privateKeyPkcs8Pem || !creds?.e2ee?.publicKeyB64Url) {
    throw new Error('No E2EE key pair found. Run `tingdong-agent pair-e2e` first.');
  }
  const decrypted = [];
  const undecryptable = [];
  let acked = 0;
  let ackedUndecryptable = 0;
  let hasMore = false;
  const seen = new Set();

  for (let page = 0; page < MAX_INBOX_PAGES; page += 1) {
    const q = new URLSearchParams({ limit: String(limit) });
    const res = await authedFetch({
      store,
      path: `/mcp/inbox?${q.toString()}`,
      method: 'GET',
      headers: { accept: 'application/json' },
      fetchImpl,
    });
    const data = await readJsonSafe(res);
    if (!res.ok) {
      throw new Error(`Pulling E2EE inbox failed (${res.status}): ${data.error || data.raw || 'unknown error'}`);
    }
    const items = Array.isArray(data.items) ? data.items : [];
    hasMore = Boolean(data.has_more);
    const okIds = [];
    const badIds = [];
    for (const item of items) {
      const id = item && typeof item.id === 'string' ? item.id : null;
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      try {
        const payload = openEnvelope(creds.e2ee.privateKeyPkcs8Pem, creds.e2ee.publicKeyB64Url, item);
        decrypted.push({
          id,
          created_at: item.created_at || null,
          expires_at: item.expires_at || null,
          payload,
        });
        if (id && ITEM_ID.test(id)) okIds.push(id);
      } catch (err) {
        undecryptable.push({ id, error: errorMessage(err) });
        if (id && ITEM_ID.test(id)) badIds.push(id);
      }
    }
    if (!ack) break;
    const toAck = [...okIds, ...badIds];
    if (toAck.length > 0) {
      await ackIds({ store, ids: toAck, fetchImpl });
      acked += okIds.length;
      ackedUndecryptable += badIds.length;
    }
    // Stop when the server has nothing more, or when this page made no progress (nothing could be acked).
    if (!hasMore || toAck.length === 0) break;
  }
  return { items: decrypted, undecryptable, acked, acked_undecryptable: ackedUndecryptable, has_more: hasMore };
}

export async function revokeAndLogout({ store, fetchImpl = globalThis.fetch } = {}) {
  let creds = null;
  let note;
  try {
    creds = store.read();
  } catch (err) {
    note = errorMessage(err);
  }
  let revoked = false;
  if (creds) {
    let base = null;
    try {
      base = storedEndpoint(creds);
    } catch (err) {
      note = `${errorMessage(err)} The token was not sent there; local credentials are deleted.`;
    }
    const tokenToRevoke = creds.refresh_token || creds.access_token;
    if (base && tokenToRevoke) {
      const form = new URLSearchParams({ token: tokenToRevoke });
      if (creds.client_id) form.set('client_id', creds.client_id);
      try {
        const res = await fetchImpl(`${base}/oauth/revoke`, withTimeout({
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
        }));
        revoked = res.ok;
      } catch {
        // Best-effort remote revocation; always clear local credentials
      }
    }
  }
  store.clear();
  return note ? { logged_out: true, revoked, note } : { logged_out: true, revoked };
}
