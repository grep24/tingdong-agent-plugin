import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, statSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PassThrough } from 'node:stream';

const execFileAsync = promisify(execFile);
import {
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
} from '../lib/index.mjs';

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
  };

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url, 'http://127.0.0.1');

    if (req.method === 'POST' && url.pathname === '/oauth/device_authorization') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        device_code: 'dev_code_abc',
        user_code: 'AB12CD',
        verification_uri: `${url.origin}/device`,
        verification_uri_complete: `${url.origin}/device?user_code=AB12CD`,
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
        if (state.pollCount === 1) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'authorization_pending' }));
          return;
        }
        if (state.pollCount === 2) {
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
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: state.inboxItems }));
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
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2026-07-28' } },
      { store },
    );
    assert.equal(initResp.result.protocolVersion, '2026-07-28');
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
      id: 'env_1',
      created_at: '2026-12-12T01:00:00Z',
      expires_at: '2027-01-11T01:00:00Z',
      ...sealed,
    });

    const pulled = await pullInbox({ store, ack: true });
    assert.equal(pulled.items.length, 1);
    assert.equal(pulled.acked, 1);
    assert.equal(pulled.items[0].payload.title, 'Board Recap');
    assert.deepEqual(mock.state.ackedIds, ['env_1']);
    assert.equal(mock.state.inboxItems.length, 0);

    // Logout revokes and deletes local credentials
    await revokeAndLogout({ store });
    assert.equal(store.read(), null);
    assert.deepEqual(mock.state.revokedTokens, ['ref_rotated_1']);
  } finally {
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI executable works end-to-end against mock server', async () => {
  const dir = makeTempDir();
  const mock = await startMockServer();
  try {
    chmodSync(BIN_PATH, 0o755);
    const env = { ...process.env, TINGDONG_AGENT_HOME: dir };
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
