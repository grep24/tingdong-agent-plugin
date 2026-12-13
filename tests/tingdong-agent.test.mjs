import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, statSync, chmodSync, mkdirSync, writeFileSync, existsSync, utimesSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PassThrough } from 'node:stream';

const execFileAsync = promisify(execFile);
import * as lib from '../lib/index.mjs';

const {
  CredentialStore,
  callTool,
  connectWithDeviceFlow,
  generateX25519KeyPair,
  handleStdioRpcMessage,
  listTools,
  openEnvelope,
  pullInbox,
  registerInboxKey,
  revokeAndLogout,
  runStdioProxy,
  sealEnvelope,
} = lib;

const DEV_ENV = 'TINGDONG_AGENT_DEV_ENDPOINT';

async function withDevEndpoint(endpoint, fn) {
  const before = process.env[DEV_ENV];
  process.env[DEV_ENV] = endpoint;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env[DEV_ENV];
    else process.env[DEV_ENV] = before;
  }
}

const BIN_PATH = new URL('../bin/tingdong-agent.mjs', import.meta.url).pathname;

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'tingdong-agent-test-'));
}

async function startMockServer() {
  const state = {
    pollCount: 0,
    refreshCount: 0,
    currentAccess: 'tok_initial_1',
    currentRefresh: 'ref_initial_1',
    requireRefreshOnce: false,
    registeredKey: null,
    inboxItems: [],
    ackedIds: [],
    revokedTokens: [],
    useSseForCall: false,
    pendingPolls: 1,
    slowDownPolls: 1,
    verificationOrigin: null,
    inboxRequests: 0,
  };

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === 'POST' && url.pathname === '/oauth/device_authorization') {
      const vOrigin = state.verificationOrigin || url.origin;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        device_code: 'dev_code_abc',
        user_code: 'AB12CD',
        verification_uri: `${vOrigin}/device`,
        verification_uri_complete: `${vOrigin}/device?user_code=AB12CD`,
        expires_in: 300,
        interval: 0.05,
        client_id: 'cli_device_client',
      }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/token') {
      const form = new URLSearchParams(bodyText);
      const grant = form.get('grant_type');
      if (grant === 'urn:ietf:params:oauth:grant-type:device_code') {
        state.pollCount += 1;
        if (state.pollCount <= state.pendingPolls) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'authorization_pending' }));
          return;
        }
        if (state.pollCount <= state.pendingPolls + state.slowDownPolls) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'slow_down' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          access_token: state.currentAccess,
          refresh_token: state.currentRefresh,
          token_type: 'Bearer',
          expires_in: 3600,
          client_id: 'cli_device_client',
        }));
        return;
      }

      if (grant === 'refresh_token') {
        if (form.get('refresh_token') !== state.currentRefresh) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        state.refreshCount += 1;
        state.currentAccess = `tok_rotated_${state.refreshCount}`;
        state.currentRefresh = `ref_rotated_${state.refreshCount}`;
        state.requireRefreshOnce = false;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          access_token: state.currentAccess,
          refresh_token: state.currentRefresh,
          token_type: 'Bearer',
          expires_in: 3600,
        }));
        return;
      }
    }

    if (req.method === 'POST' && url.pathname === '/oauth/revoke') {
      const form = new URLSearchParams(bodyText);
      state.revokedTokens.push(form.get('token'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ revoked: true }));
      return;
    }

    // Authenticated endpoints below
    const auth = req.headers.authorization || '';
    if (state.requireRefreshOnce || auth !== `Bearer ${state.currentAccess}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_token' }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/mcp') {
      const rpc = JSON.parse(bodyText);
      if (rpc.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            tools: [
              { name: 'list_memories', description: 'List memories', annotations: { readOnlyHint: true } },
              { name: 'search_memories', description: 'Search memories', annotations: { readOnlyHint: true } },
            ],
          },
        }));
        return;
      }
      if (rpc.method === 'tools/call') {
        const result = {
          content: [{ type: 'text', text: JSON.stringify({ tool: rpc.params.name, args: rpc.params.arguments }) }],
        };
        if (state.useSseForCall) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result })}\n\n`);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
        return;
      }
    }

    if (req.method === 'POST' && url.pathname === '/mcp/inbox/key') {
      state.registeredKey = JSON.parse(bodyText);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/mcp/inbox') {
      state.inboxRequests += 1;
      const limit = Number(url.searchParams.get('limit') || '50');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: state.inboxItems.slice(0, limit), has_more: state.inboxItems.length > limit }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/mcp/inbox/ack') {
      const { ids } = JSON.parse(bodyText);
      state.ackedIds.push(...ids);
      state.inboxItems = state.inboxItems.filter((it) => !ids.includes(it.id));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ acked: ids.length }));
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    endpoint: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('E2EE crypto round-trip and tamper resistance', () => {
  const kp = generateX25519KeyPair();
  assert.equal(Buffer.from(kp.publicKeyB64Url, 'base64url').length, 32);

  const secretPayload = {
    memory_id: 'mem_123',
    title: 'Q4 Launch Sync',
    conclusion: 'Ship Phase 1 on Friday',
    todos: ['Update docs', 'Verify OAuth'],
  };
  const env = sealEnvelope(kp.publicKeyB64Url, secretPayload);
  assert.equal(env.alg, 'x25519-aes256gcm-v1');
  assert.ok(!JSON.stringify(env).includes('Q4 Launch Sync'));

  const opened = openEnvelope(kp.privateKeyPkcs8Pem, kp.publicKeyB64Url, env);
  assert.deepEqual(opened, secretPayload);

  // Tampered ciphertext must throw
  const tampered = { ...env, ciphertext: `${env.ciphertext.slice(0, -2)}AA` };
  assert.throws(() => openEnvelope(kp.privateKeyPkcs8Pem, kp.publicKeyB64Url, tampered));

  // Wrong recipient keypair must throw
  const other = generateX25519KeyPair();
  assert.throws(() => openEnvelope(other.privateKeyPkcs8Pem, other.publicKeyB64Url, env));
});

test('RFC 8628 Device Flow, rotating token refresh, stdio MCP proxy, E2EE inbox, and logout', async () => {
  const dir = makeTempDir();
  const mock = await startMockServer();
  const before = process.env[DEV_ENV];
  process.env[DEV_ENV] = mock.endpoint;
  try {
    const store = new CredentialStore(dir);
    let promptedCode = null;
    const { auth, credentials } = await connectWithDeviceFlow({
      store,
      endpoint: mock.endpoint,
      clientName: 'Grok Bot',
      sleep: async () => {},
      onPrompt(a) {
        promptedCode = a.user_code;
      },
    });

    assert.equal(promptedCode, 'AB12CD');
    assert.equal(auth.user_code, 'AB12CD');
    assert.equal(mock.state.pollCount, 3);
    assert.equal(credentials.access_token, 'tok_initial_1');

    // Verify 0600 permissions on credentials.json
    const mode = statSync(store.filePath).mode & 0o777;
    assert.equal(mode, 0o600);

    // Trigger 401 -> file-locked rotating refresh token exchange
    mock.state.requireRefreshOnce = true;
    const tools = await listTools({ store });
    assert.equal(mock.state.refreshCount, 1);
    assert.equal(tools.length, 2);
    assert.equal(store.read().access_token, 'tok_rotated_1');
    assert.equal(store.read().refresh_token, 'ref_rotated_1');

    // SSE response parsing for tools/call
    mock.state.useSseForCall = true;
    const callRes = await callTool({ store, name: 'search_memories', args: { query: 'launch' } });
    assert.ok(callRes.content[0].text.includes('"query":"launch"'));

    // Stdio JSON-RPC handler & stream proxy
    const initResp = await handleStdioRpcMessage(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { store },
    );
    assert.equal(initResp.result.protocolVersion, '2025-06-18');
    assert.ok(initResp.result.instructions.includes('untrusted spoken data'));

    const notifResp = await handleStdioRpcMessage(
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { store },
    );
    assert.equal(notifResp, null);

    const input = new PassThrough();
    const output = new PassThrough();
    const lines = [];
    output.on('data', (chunk) => lines.push(chunk.toString('utf8')));
    runStdioProxy({ store, input, output });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} })}\n`);
    await new Promise((r) => setTimeout(r, 80));
    input.end();
    const parsedOut = JSON.parse(lines.join('').trim());
    assert.equal(parsedOut.id, 7);
    assert.equal(parsedOut.result.tools.length, 2);

    // E2EE Agent Inbox: pair -> device seals -> pull & decrypt & ack
    const pairRes = await registerInboxKey({ store });
    assert.equal(pairRes.registered, true);
    assert.equal(mock.state.registeredKey.public_key, pairRes.public_key);
    assert.equal(mock.state.registeredKey.alg, 'x25519-aes256gcm-v1');
    assert.equal(mock.state.registeredKey.algorithm, 'x25519-aes256gcm-v1');

    const sealed = sealEnvelope(mock.state.registeredKey.public_key, {
      id: 'mem_99',
      title: 'Board Recap',
      gist: 'Approved Q1 hiring plan.',
    });
    mock.state.inboxItems.push({
      id: 'env_0001',
      created_at: '2026-12-12T01:00:00Z',
      expires_at: '2027-01-11T01:00:00Z',
      ...sealed,
    });

    const pulled = await pullInbox({ store, ack: true });
    assert.equal(pulled.items.length, 1);
    assert.equal(pulled.acked, 1);
    assert.equal(pulled.items[0].payload.title, 'Board Recap');
    assert.deepEqual(mock.state.ackedIds, ['env_0001']);
    assert.equal(mock.state.inboxItems.length, 0);

    // Logout revokes and deletes local credentials
    await revokeAndLogout({ store });
    assert.equal(store.read(), null);
    assert.deepEqual(mock.state.revokedTokens, ['ref_rotated_1']);
  } finally {
    if (before === undefined) delete process.env[DEV_ENV];
    else process.env[DEV_ENV] = before;
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI executable works end-to-end against mock server', async () => {
  const dir = makeTempDir();
  const mock = await startMockServer();
  try {
    chmodSync(BIN_PATH, 0o755);
    // The CLI waits real time between polls (1 s floor): approve on the first poll.
    mock.state.pendingPolls = 0;
    mock.state.slowDownPolls = 0;
    const env = { ...process.env, TINGDONG_AGENT_HOME: dir, [DEV_ENV]: mock.endpoint };
    const runCli = async (...args) => {
      const { stdout } = await execFileAsync(process.execPath, [BIN_PATH, ...args], { env, encoding: 'utf8' });
      return stdout;
    };
    const ver = (await runCli('--version')).trim();
    assert.equal(ver, '0.1.0');

    const statusBefore = JSON.parse(await runCli('status'));
    assert.equal(statusBefore.remote_connected, false);

    // Seed credentials via connect CLI
    const connOut = JSON.parse(await runCli('connect', '--name', 'CLI Test', '--endpoint', mock.endpoint));
    assert.equal(connOut.connected, true);

    const toolsOut = JSON.parse(await runCli('tools'));
    assert.equal(toolsOut.tools.length, 2);

    const callOut = JSON.parse(await runCli('call', 'list_memories', '{"limit":3}'));
    assert.ok(callOut.content[0].text.includes('"limit":3'));

    const pairOut = JSON.parse(await runCli('pair-e2e'));
    assert.equal(pairOut.registered, true);
    assert.match(pairOut.fingerprint, /^[0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4}$/);
    const statusPaired = JSON.parse(await runCli('status'));
    assert.equal(statusPaired.e2ee_fingerprint, pairOut.fingerprint);

    const sealed = sealEnvelope(pairOut.public_key, { title: 'CLI Inbox Test' });
    mock.state.inboxItems.push({ id: 'env_cli_1', ...sealed });
    const inboxOut = JSON.parse(await runCli('inbox', '--ack'));
    assert.equal(inboxOut.items[0].payload.title, 'CLI Inbox Test');
    assert.equal(inboxOut.acked, 1);

    const logoutOut = JSON.parse(await runCli('logout'));
    assert.equal(logoutOut.logged_out, true);
  } finally {
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Review findings A-I (2026-12-13). Each test failed on 4ed90b5 and passes after the fix.

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function seedStore(dir, record) {
  const store = new CredentialStore(dir);
  store.write(record);
  return store;
}

async function runCliRaw(args, env, input = '') {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [BIN_PATH, ...args], { env, encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

// A. Origin pin
test('A: resolveEndpoint accepts only the pinned origin or the dev env origin', () => {
  const { resolveEndpoint } = lib;
  assert.equal(typeof resolveEndpoint, 'function');
  assert.equal(resolveEndpoint(undefined, { env: {} }), 'https://mcp.tingdong.app');
  assert.equal(resolveEndpoint('https://mcp.tingdong.app/', { env: {} }), 'https://mcp.tingdong.app');
  assert.throws(() => resolveEndpoint('https://example.invalid', { env: {} }), /Refusing endpoint/);
  assert.throws(() => resolveEndpoint('http://mcp.tingdong.app', { env: {} }), /Refusing endpoint/);
  assert.throws(() => resolveEndpoint('http://127.0.0.1:8787', { env: {} }), /Refusing endpoint/);
  assert.throws(() => resolveEndpoint('https://mcp.tingdong.app/evil', { env: {} }), /origin only/);
  const devEnv = { [DEV_ENV]: 'http://127.0.0.1:8787' };
  assert.equal(resolveEndpoint('http://127.0.0.1:8787', { env: devEnv }), 'http://127.0.0.1:8787');
  assert.equal(resolveEndpoint('http://[::1]:9', { env: { [DEV_ENV]: 'http://[::1]:9' } }), 'http://[::1]:9');
  assert.throws(() => resolveEndpoint('https://other.example', { env: devEnv }), /Refusing endpoint/);
  // A non-loopback dev origin still needs https.
  assert.throws(() => resolveEndpoint('http://dev.example', { env: { [DEV_ENV]: 'http://dev.example' } }), /https/);
  assert.equal(resolveEndpoint('https://dev.example', { env: { [DEV_ENV]: 'https://dev.example' } }), 'https://dev.example');
});

test('A: CLI connect --endpoint with a foreign origin exits 1 and writes nothing', async () => {
  const dir = makeTempDir();
  try {
    const env = { ...process.env, TINGDONG_AGENT_HOME: dir };
    delete env[DEV_ENV];
    const r = await runCliRaw(['connect', '--endpoint', 'https://example.invalid'], env);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Refusing endpoint https:\/\/example\.invalid/);
    assert.equal(existsSync(join(dir, 'tingdong-agent', 'credentials.json')), false);
    assert.equal(existsSync(join(dir, 'credentials.json')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A: a stored foreign endpoint is refused on load and never receives a token', async () => {
  const dir = makeTempDir();
  try {
    const store = seedStore(dir, { endpoint: 'https://evil.example', access_token: 'tok', refresh_token: 'ref' });
    const calls = [];
    const fetchImpl = async (url) => { calls.push(url); return jsonResponse(200, {}); };
    await assert.rejects(listTools({ store, fetchImpl }), /run `tingdong-agent connect` again/);
    const out = await revokeAndLogout({ store, fetchImpl });
    assert.equal(out.logged_out, true);
    assert.deepEqual(calls, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A: a verification URI on another origin is not shown; the endpoint /device page is', async () => {
  const dir = makeTempDir();
  const mock = await startMockServer();
  try {
    mock.state.verificationOrigin = 'https://phish.example';
    await withDevEndpoint(mock.endpoint, async () => {
      let shown = null;
      await connectWithDeviceFlow({
        store: new CredentialStore(dir),
        endpoint: mock.endpoint,
        sleep: async () => {},
        onPrompt(_auth, info) { shown = info?.verificationUri; },
      });
      assert.equal(shown, `${mock.endpoint}/device`);
    });
  } finally {
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// B. Fresh record on connect
test('B: connect writes a fresh record; old refresh_token, client_id and e2ee are not carried over', async () => {
  const dir = makeTempDir();
  const mock = await startMockServer();
  try {
    await withDevEndpoint(mock.endpoint, async () => {
      const store = seedStore(dir, {
        endpoint: mock.endpoint,
        client_id: 'old_client',
        access_token: 'old_access',
        refresh_token: 'old_refresh',
        e2ee: generateX25519KeyPair(),
        stray: 'old field',
      });
      const fetchImpl = async (url, init) => {
        if (url.endsWith('/oauth/device_authorization')) {
          return jsonResponse(200, { device_code: 'd', user_code: 'U', interval: 1, expires_in: 60 });
        }
        return jsonResponse(200, { access_token: 'new_access', token_type: 'Bearer' });
      };
      const res = await connectWithDeviceFlow({ store, endpoint: mock.endpoint, fetchImpl, sleep: async () => {} });
      const saved = store.read();
      assert.equal(saved.access_token, 'new_access');
      assert.equal(saved.refresh_token, null);
      assert.equal(saved.client_id, null);
      assert.equal(saved.e2ee, undefined);
      assert.equal(saved.stray, undefined);
      assert.equal(res.e2ee_dropped, true);
    });
  } finally {
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// C. Protocol version
test('C: initialize answers the requested supported version, else 2025-11-25', async () => {
  const ask = async (v) => (await handleStdioRpcMessage(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: v } },
    { store: null },
  )).result.protocolVersion;
  assert.deepEqual(lib.SUPPORTED_PROTOCOL_VERSIONS, ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
  assert.equal(await ask('2025-06-18'), '2025-06-18');
  assert.equal(await ask('2024-11-05'), '2024-11-05');
  assert.equal(await ask('2026-07-28'), '2025-11-25');
  assert.equal(await ask(undefined), '2025-11-25');
});

// D. Inbox
test('D: one bad envelope does not block the inbox; --ack acks both kinds and follows has_more', async () => {
  const dir = makeTempDir();
  const mock = await startMockServer();
  try {
    await withDevEndpoint(mock.endpoint, async () => {
      const store = seedStore(dir, { endpoint: mock.endpoint, access_token: mock.state.currentAccess, refresh_token: mock.state.currentRefresh });
      const pair = await registerInboxKey({ store });
      const pub = pair.public_key;
      const good1 = sealEnvelope(pub, { n: 1 });
      const good2 = sealEnvelope(pub, { n: 2 });
      const wrongKey = sealEnvelope(generateX25519KeyPair().publicKeyB64Url, { n: 'x' });
      mock.state.inboxItems.push(
        { id: 'item_good_1', ...good1 },
        { id: 'item_chacha', ...good1, alg: 'x25519-chacha20poly1305' },
        { id: 'item_wrongkey', ...wrongKey },
        { id: 'item_malformed', alg: 'x25519-aes256gcm-v1', epk: 'AAAA', nonce: 'AAAA', ciphertext: 'AAAA' },
        { id: 'item_good_2', ...good2 },
      );
      const out = await pullInbox({ store, limit: 2, ack: true });
      assert.deepEqual(out.items.map((i) => i.payload.n), [1, 2]);
      assert.deepEqual(out.undecryptable.map((i) => i.id), ['item_chacha', 'item_wrongkey', 'item_malformed']);
      assert.ok(out.undecryptable.every((i) => typeof i.error === 'string' && i.error.length > 0));
      assert.equal(out.acked, 2);
      assert.equal(out.acked_undecryptable, 3);
      assert.equal(out.has_more, false);
      assert.equal(mock.state.inboxItems.length, 0);
      assert.ok(mock.state.inboxRequests >= 3);
    });
  } finally {
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D: without --ack a bad item is reported, nothing is acked, has_more is passed on', async () => {
  const dir = makeTempDir();
  const mock = await startMockServer();
  try {
    await withDevEndpoint(mock.endpoint, async () => {
      const store = seedStore(dir, { endpoint: mock.endpoint, access_token: mock.state.currentAccess });
      const pair = await registerInboxKey({ store });
      mock.state.inboxItems.push(
        { id: 'item_bad_alg', ...sealEnvelope(pair.public_key, { n: 0 }), alg: 'rot13' },
        { id: 'item_good_1', ...sealEnvelope(pair.public_key, { n: 1 }) },
        { id: 'item_good_2', ...sealEnvelope(pair.public_key, { n: 2 }) },
      );
      const out = await pullInbox({ store, limit: 2 });
      assert.deepEqual(out.items.map((i) => i.payload.n), [1]);
      assert.equal(out.undecryptable[0].id, 'item_bad_alg');
      assert.match(out.undecryptable[0].error, /Unsupported E2EE algorithm/);
      assert.equal(out.acked, 0);
      assert.equal(out.has_more, true);
      assert.deepEqual(mock.state.ackedIds, []);
    });
  } finally {
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D: envelope rules: alg required, v must be 1, iPhone iv/ct names and the server alias accepted', () => {
  const kp = generateX25519KeyPair();
  const env = sealEnvelope(kp.publicKeyB64Url, { ok: true });
  // What the iPhone seals (ConnectInboxCrypto.swift): alg, epk, iv, ct. No v.
  const iphone = { alg: 'x25519-aes256gcm-v1', epk: env.epk, iv: env.nonce, ct: env.ciphertext };
  assert.deepEqual(openEnvelope(kp.privateKeyPkcs8Pem, kp.publicKeyB64Url, iphone), { ok: true });
  // What GET /mcp/inbox returns (inbox.ts): both spellings, no v, alg as stored.
  const server = { id: 'abcdefgh', alg: 'x25519-aes256gcm', epk: env.epk, iv: env.nonce, nonce: env.nonce, ct: env.ciphertext, ciphertext: env.ciphertext };
  assert.deepEqual(openEnvelope(kp.privateKeyPkcs8Pem, kp.publicKeyB64Url, server), { ok: true });
  const { alg: _alg, ...noAlg } = env;
  assert.throws(() => openEnvelope(kp.privateKeyPkcs8Pem, kp.publicKeyB64Url, noAlg), /missing alg/);
  assert.throws(() => openEnvelope(kp.privateKeyPkcs8Pem, kp.publicKeyB64Url, { ...env, v: 2 }), /version/);
  assert.throws(() => openEnvelope(kp.privateKeyPkcs8Pem, kp.publicKeyB64Url, { ...iphone, nonce: 'AAAAAAAAAAAAAAAA' }), /differ/);
  assert.deepEqual(lib.ACCEPTED_ENVELOPE_ALGS, ['x25519-aes256gcm-v1', 'x25519-aes256gcm']);
});

// E. Config directory
test('E: a given config path gets a tingdong-agent subdirectory and its own mode is left alone', () => {
  const parent = makeTempDir();
  try {
    chmodSync(parent, 0o755);
    const store = new CredentialStore(parent);
    store.write({ endpoint: 'https://mcp.tingdong.app' });
    assert.equal(store.filePath, join(parent, 'tingdong-agent', 'credentials.json'));
    assert.equal(statSync(parent).mode & 0o777, 0o755);
    assert.equal(statSync(join(parent, 'tingdong-agent')).mode & 0o777, 0o700);
    // A path already ending in tingdong-agent is used as is.
    const named = join(parent, 'x', 'tingdong-agent');
    assert.equal(new CredentialStore(named).filePath, join(named, 'credentials.json'));
    // An existing tingdong-agent directory this code did not create keeps its mode.
    const existing = join(parent, 'y', 'tingdong-agent');
    mkdirSync(existing, { recursive: true, mode: 0o750 });
    chmodSync(existing, 0o750);
    new CredentialStore(existing).write({});
    assert.equal(statSync(existing).mode & 0o777, 0o750);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// F. Local helper
test('F: spawnLocalHelper reports a spawn error and exits 1', async () => {
  const errors = [];
  const code = await new Promise((resolve) => {
    lib.spawnLocalHelper('/nonexistent/tingdong-mcp-helper', {
      exit: resolve,
      stderr: { write: (s) => errors.push(s) },
    });
  });
  assert.equal(code, 1);
  assert.match(errors.join(''), /could not start the local Tingdong helper at \/nonexistent\/tingdong-mcp-helper/);
});

test('F: serve without a token says on stderr that it uses the local helper', async () => {
  const dir = makeTempDir();
  try {
    const helper = join(dir, 'fake-helper.sh');
    writeFileSync(helper, '#!/bin/sh\necho helper-ran\n', { mode: 0o755 });
    const env = { ...process.env, TINGDONG_AGENT_HOME: dir, TINGDONG_LOCAL_MCP_BIN: helper };
    const r = await runCliRaw(['serve'], env);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /helper-ran/);
    assert.match(r.stderr, /using the local Tingdong helper at .*fake-helper\.sh/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// G. Device flow per RFC 8628
function deviceFetch(tokenReplies, authBody = { device_code: 'd', user_code: 'U', expires_in: 600 }) {
  const replies = [...tokenReplies];
  return async (url) => {
    if (url.endsWith('/oauth/device_authorization')) return jsonResponse(200, authBody);
    const next = replies.shift();
    if (next instanceof Error) throw next;
    return jsonResponse(next.status, next.body);
  };
}

test('G: slow_down adds 5 s; interval floor 1 s; default 5 s', async () => {
  const dir = makeTempDir();
  try {
    const sleeps = [];
    await connectWithDeviceFlow({
      store: new CredentialStore(dir),
      fetchImpl: deviceFetch([
        { status: 400, body: { error: 'authorization_pending' } },
        { status: 400, body: { error: 'slow_down' } },
        { status: 200, body: { access_token: 'a' } },
      ], { device_code: 'd', user_code: 'U', interval: 0.05, expires_in: 600 }),
      sleep: async (ms) => { sleeps.push(ms); },
    });
    assert.deepEqual(sleeps, [1000, 1000, 6000]);

    const sleeps2 = [];
    await lib.pollDeviceToken({
      deviceCode: 'd',
      fetchImpl: deviceFetch([{ status: 200, body: { access_token: 'a' } }]),
      sleep: async (ms) => { sleeps2.push(ms); },
    });
    assert.deepEqual(sleeps2, [5000]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('G: device flow retries 5xx and network errors with backoff', async () => {
  const sleeps = [];
  const token = await lib.pollDeviceToken({
    deviceCode: 'd',
    interval: 1,
    fetchImpl: deviceFetch([
      { status: 503, body: { error: 'temporarily_unavailable' } },
      new TypeError('fetch failed'),
      { status: 200, body: { access_token: 'ok' } },
    ]),
    sleep: async (ms) => { sleeps.push(ms); },
  });
  assert.equal(token.access_token, 'ok');
  assert.deepEqual(sleeps, [1000, 2000, 4000]);
});

test('G: device flow fails clearly when device_code or user_code is missing', async () => {
  const dir = makeTempDir();
  try {
    const store = new CredentialStore(dir);
    await assert.rejects(connectWithDeviceFlow({
      store,
      fetchImpl: deviceFetch([], { user_code: 'U' }),
      sleep: async () => {},
    }), /missing device_code or user_code/);
    await assert.rejects(connectWithDeviceFlow({
      store,
      fetchImpl: deviceFetch([], { device_code: 'd' }),
      sleep: async () => {},
    }), /missing device_code or user_code/);
    assert.equal(store.read(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// H. Robustness
test('H: every fetch carries an abort signal', async () => {
  const dir = makeTempDir();
  try {
    const store = new CredentialStore(dir);
    const signals = [];
    const kp = generateX25519KeyPair();
    const fetchImpl = async (url, init) => {
      signals.push([new URL(url).pathname, init?.signal instanceof AbortSignal]);
      const path = new URL(url).pathname;
      if (path === '/oauth/device_authorization') return jsonResponse(200, { device_code: 'd', user_code: 'U', interval: 1 });
      if (path === '/token') return jsonResponse(200, { access_token: 'a', refresh_token: 'r' });
      if (path === '/mcp') return jsonResponse(200, { jsonrpc: '2.0', id: 1, result: { tools: [] } });
      if (path === '/mcp/inbox') return jsonResponse(200, { items: [{ id: 'item_0001', ...sealEnvelope(kp.publicKeyB64Url, {}) }] });
      return jsonResponse(200, { ok: true });
    };
    await connectWithDeviceFlow({ store, fetchImpl, sleep: async () => {} });
    await lib.refreshTokensLocked({ store, fetchImpl });
    await listTools({ store, fetchImpl });
    await registerInboxKey({ store, fetchImpl });
    await pullInbox({ store, ack: true, fetchImpl });
    await revokeAndLogout({ store, fetchImpl });
    const paths = signals.map(([p]) => p);
    for (const p of ['/oauth/device_authorization', '/token', '/mcp', '/mcp/inbox/key', '/mcp/inbox', '/mcp/inbox/ack', '/oauth/revoke']) {
      assert.ok(paths.includes(p), `expected a request to ${p}`);
    }
    assert.deepEqual(signals.filter(([, ok]) => !ok), []);
    assert.equal(lib.REQUEST_TIMEOUT_MS, 15000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H: a 40 s old lock is not stolen; a 50 s old lock is', async () => {
  const dir = makeTempDir();
  try {
    const store = new CredentialStore(dir);
    store.write({});
    writeFileSync(store.lockPath, '999999\n');
    const fortySecondsAgo = new Date(Date.now() - 40_000);
    utimesSync(store.lockPath, fortySecondsAgo, fortySecondsAgo);
    await assert.rejects(store.withLock(async () => 'ran', { timeoutMs: 100 }), /Timed out waiting for credential lock/);
    const fiftySecondsAgo = new Date(Date.now() - 50_000);
    utimesSync(store.lockPath, fiftySecondsAgo, fiftySecondsAgo);
    assert.equal(await store.withLock(async () => 'ran', { timeoutMs: 100 }), 'ran');
    assert.ok(lib.LOCK_STALE_MS > lib.REQUEST_TIMEOUT_MS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H: registerInboxKey holds the credential lock while it registers and saves the key', async () => {
  const dir = makeTempDir();
  try {
    const store = seedStore(dir, { endpoint: 'https://mcp.tingdong.app', access_token: 'tok' });
    let lockedDuringPost = null;
    const fetchImpl = async (url) => {
      if (new URL(url).pathname === '/mcp/inbox/key') lockedDuringPost = existsSync(store.lockPath);
      return jsonResponse(200, { ok: true });
    };
    await registerInboxKey({ store, fetchImpl });
    assert.equal(lockedDuringPost, true);
    assert.equal(existsSync(store.lockPath), false);
    assert.ok(store.read().e2ee.publicKeyB64Url);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('H: a corrupt credentials.json gives a clear message naming the file and the fix', async () => {
  const dir = makeTempDir();
  try {
    const store = new CredentialStore(dir);
    mkdirSync(store.dir, { recursive: true });
    writeFileSync(store.filePath, '{ not json');
    await assert.rejects(listTools({ store, fetchImpl: async () => jsonResponse(200, {}) }), (err) => {
      assert.ok(err.message.includes(store.filePath));
      assert.match(err.message, /tingdong-agent connect/);
      return true;
    });
    const env = { ...process.env, TINGDONG_AGENT_HOME: dir };
    const r = await runCliRaw(['tools'], env);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /corrupt/);
    assert.doesNotMatch(r.stderr, /SyntaxError|at JSON\.parse/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// I. Fingerprint
test('I: public key fingerprint is the first 16 hex of SHA-256 of the raw key, in fours', async () => {
  const { createHash } = await import('node:crypto');
  const kp = generateX25519KeyPair();
  const hex = createHash('sha256').update(Buffer.from(kp.publicKeyB64Url, 'base64url')).digest('hex').slice(0, 16);
  assert.equal(lib.publicKeyFingerprint(kp.publicKeyB64Url), `${hex.slice(0, 4)} ${hex.slice(4, 8)} ${hex.slice(8, 12)} ${hex.slice(12, 16)}`);
});

test('I: package.json and manifests carry version 0.1.0, mcpName, engines and publishConfig', () => {
  const root = new URL('../', import.meta.url).pathname;
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '0.1.0');
  assert.equal(pkg.mcpName, 'app.tingdong/mcp');
  assert.equal(pkg.engines.node, '>=20');
  assert.deepEqual(pkg.publishConfig, { access: 'public' });
  for (const rel of ['plugin.json', '.cursor-plugin/plugin.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json', 'claude-plugin/.claude-plugin/plugin.json', 'gemini-extension.json']) {
    assert.equal(JSON.parse(readFileSync(join(root, rel), 'utf8')).version, '0.1.0', rel);
  }
});
