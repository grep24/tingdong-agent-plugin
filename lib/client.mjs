import { E2EE_ALGORITHM, generateX25519KeyPair, openEnvelope } from './crypto.mjs';
import { DEFAULT_ENDPOINT } from './store.mjs';

export function normalizeEndpoint(endpoint = DEFAULT_ENDPOINT) {
  return String(endpoint || DEFAULT_ENDPOINT).replace(/\/+$/, '');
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
  endpoint = DEFAULT_ENDPOINT,
  clientName = 'Tingdong Agent',
  scope = 'memories:read',
  fetchImpl = globalThis.fetch,
} = {}) {
  const base = normalizeEndpoint(endpoint);
  const body = new URLSearchParams({
    client_name: clientName,
    scope,
  });
  const res = await fetchImpl(`${base}/oauth/device_authorization`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: body.toString(),
  });
  const data = await readJsonSafe(res);
  if (!res.ok) {
    throw new Error(`Device authorization failed (${res.status}): ${data.error_description || data.error || data.raw || 'unknown error'}`);
  }
  return data;
}

export async function pollDeviceToken({
  endpoint = DEFAULT_ENDPOINT,
  deviceCode,
  clientId,
  interval = 3,
  expiresIn = 600,
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  onPoll,
} = {}) {
  const base = normalizeEndpoint(endpoint);
  const deadline = Date.now() + Number(expiresIn) * 1000;
  let waitSec = Math.max(0.05, Number(interval) || 3);

  while (Date.now() < deadline) {
    await sleep(waitSec * 1000);
    if (onPoll) onPoll();
    const form = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: deviceCode,
    });
    if (clientId) form.set('client_id', clientId);
    const res = await fetchImpl(`${base}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form.toString(),
    });
    const data = await readJsonSafe(res);
    if (res.ok && data.access_token) {
      return data;
    }
    const errCode = data.error;
    if (errCode === 'authorization_pending') {
      continue;
    }
    if (errCode === 'slow_down') {
      waitSec += 2;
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
  throw new Error('Timed out waiting for iPhone or iPad approval.');
}

export async function connectWithDeviceFlow({
  store,
  endpoint = DEFAULT_ENDPOINT,
  clientName = 'Tingdong Agent',
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  onPrompt,
} = {}) {
  const base = normalizeEndpoint(endpoint);
  const auth = await startDeviceAuth({ endpoint: base, clientName, fetchImpl });
  if (onPrompt) onPrompt(auth);
  const token = await pollDeviceToken({
    endpoint: base,
    deviceCode: auth.device_code,
    clientId: auth.client_id,
    interval: auth.interval ?? 3,
    expiresIn: auth.expires_in ?? 600,
    fetchImpl,
    sleep,
  });

  const now = Date.now();
  const existing = store.read() || {};
  const record = {
    ...existing,
    endpoint: base,
    client_id: token.client_id || auth.client_id || existing.client_id || null,
    client_name: clientName,
    access_token: token.access_token,
    refresh_token: token.refresh_token || existing.refresh_token || null,
    token_type: token.token_type || 'Bearer',
    expires_at: token.expires_in ? now + Number(token.expires_in) * 1000 : null,
    updated_at: new Date(now).toISOString(),
  };
  store.write(record);
  return { auth, credentials: record };
}

export async function refreshTokensLocked({
  store,
  staleAccessToken,
  fetchImpl = globalThis.fetch,
} = {}) {
  return store.withLock(async () => {
    const current = store.read();
    if (!current || !current.refresh_token) {
      throw new Error('Not connected or missing refresh_token. Run `tingdong-agent connect`.');
    }
    // Another process already rotated the tokens while we waited for the lock.
    if (staleAccessToken && current.access_token && current.access_token !== staleAccessToken) {
      return current;
    }

    const base = normalizeEndpoint(current.endpoint);
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: current.refresh_token,
    });
    if (current.client_id) form.set('client_id', current.client_id);

    const res = await fetchImpl(`${base}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form.toString(),
    });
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
  });
}

async function authedFetch({ store, path, method = 'GET', headers = {}, body, fetchImpl = globalThis.fetch }) {
  let creds = store.read();
  if (!creds || !creds.access_token) {
    throw new Error('Not connected to Tingdong. Run `tingdong-agent connect` first.');
  }
  const base = normalizeEndpoint(creds.endpoint);
  const doRequest = (token) => fetchImpl(`${base}${path}`, {
    method,
    headers: {
      ...headers,
      authorization: `Bearer ${token}`,
    },
    body,
  });

  let res = await doRequest(creds.access_token);
  if (res.status === 401 && creds.refresh_token) {
    creds = await refreshTokensLocked({ store, staleAccessToken: creds.access_token, fetchImpl });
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
  const creds = store.read();
  if (!creds || !creds.access_token) {
    throw new Error('Not connected to Tingdong. Run `tingdong-agent connect` first.');
  }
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
  return { registered: true, algorithm: e2ee.algorithm, public_key: e2ee.publicKeyB64Url, server: data };
}

export async function pullInbox({ store, limit = 50, ack = false, fetchImpl = globalThis.fetch } = {}) {
  const creds = store.read();
  if (!creds?.e2ee?.privateKeyPkcs8Pem || !creds?.e2ee?.publicKeyB64Url) {
    throw new Error('No E2EE key pair found. Run `tingdong-agent pair-e2e` first.');
  }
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
  const decrypted = [];
  const ackIds = [];
  for (const item of items) {
    const payload = openEnvelope(creds.e2ee.privateKeyPkcs8Pem, creds.e2ee.publicKeyB64Url, item);
    decrypted.push({
      id: item.id,
      created_at: item.created_at || null,
      expires_at: item.expires_at || null,
      payload,
    });
    if (item.id) ackIds.push(item.id);
  }
  let acked = 0;
  if (ack && ackIds.length > 0) {
    const ackRes = await authedFetch({
      store,
      path: '/mcp/inbox/ack',
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ ids: ackIds }),
      fetchImpl,
    });
    if (!ackRes.ok) {
      throw new Error(`Acknowledging E2EE inbox items failed (${ackRes.status})`);
    }
    acked = ackIds.length;
  }
  return { items: decrypted, acked };
}

export async function revokeAndLogout({ store, fetchImpl = globalThis.fetch } = {}) {
  const creds = store.read();
  if (creds) {
    const base = normalizeEndpoint(creds.endpoint);
    const tokenToRevoke = creds.refresh_token || creds.access_token;
    if (tokenToRevoke) {
      const form = new URLSearchParams({ token: tokenToRevoke });
      if (creds.client_id) form.set('client_id', creds.client_id);
      try {
        await fetchImpl(`${base}/oauth/revoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
        });
      } catch {
        // Best-effort remote revocation; always clear local credentials
      }
    }
  }
  store.clear();
  return { logged_out: true };
}
