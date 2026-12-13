#!/usr/bin/env node
import {
  CredentialStore,
  DEFAULT_PROTOCOL_VERSION,
  DEV_ENDPOINT_ENV,
  PINNED_ORIGIN,
  SUPPORTED_PROTOCOL_VERSIONS,
  callTool,
  connectWithDeviceFlow,
  detectLocalHelper,
  listTools,
  publicKeyFingerprint,
  pullInbox,
  registerInboxKey,
  resolveEndpoint,
  revokeAndLogout,
  runStdioProxy,
  spawnLocalHelper,
  storedEndpoint,
} from '../lib/index.mjs';

const VERSION = '0.1.0';

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === '-h') {
      flags.help = true;
    } else if (arg === '-v') {
      flags.version = true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function printHelp() {
  process.stdout.write(`tingdong-agent v${VERSION} — Connect your Agent to Tingdong (听懂)

Usage:
  tingdong-agent connect [--name "My Agent"]
      Connect via OAuth 2.1 Device Authorization Flow (RFC 8628) and save 0600 credentials.
      Only ${PINNED_ORIGIN} is used. --endpoint accepts that origin, or the origin set in
      ${DEV_ENDPOINT_ENV} (development only); any other value is an error.

  tingdong-agent status
      Show local desktop helper detection, remote connection state, and E2EE Inbox pairing
      (with the inbox public key's fingerprint).

  tingdong-agent tools
      List available read-only MCP tools.

  tingdong-agent call <tool> ['{"limit":10}']
      Call a Tingdong MCP tool (list_memories, search_memories, get_memory, get_transcript, list_todos).

  tingdong-agent serve [--local] [--remote]
      Run as a newline-delimited stdio MCP server (protocol ${SUPPORTED_PROTOCOL_VERSIONS.join(', ')};
      an unknown requested version gets ${DEFAULT_PROTOCOL_VERSION}).
      With --local, spawns the local Mac/Windows Tingdong MCP helper if installed. Without a remote
      connection and without --remote, the local helper is used when found (a notice goes to stderr).

  tingdong-agent pair-e2e [--rotate]
      Generate an X25519 key pair (0600 local), register its public key for the E2EE Agent Inbox,
      and print the key's fingerprint.

  tingdong-agent inbox [--limit 50] [--ack]
      Pull and locally decrypt E2EE Agent Inbox items. With --ack, acknowledge decrypted items and
      items that can never be decrypted (listed under "undecryptable"), and follow further pages.

  tingdong-agent logout
      Revoke the remote token and delete local credentials.

Options:
  --config <dir>   Keep credentials in <dir>/tingdong-agent (also TINGDONG_AGENT_HOME).

Docs: https://tingdong.app/install.md · https://tingdong.app/mcp
`);
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  if (flags.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (flags.help) {
    printHelp();
    return;
  }

  let cmd = positional[0];
  if (!cmd) {
    if (!process.stdin.isTTY) {
      cmd = 'serve';
    } else {
      printHelp();
      return;
    }
  }

  const store = new CredentialStore(typeof flags.config === 'string' ? flags.config : undefined);

  if (cmd === 'connect') {
    // Validate before any network call or write: a refused endpoint exits 1 with nothing stored.
    const endpoint = resolveEndpoint(flags.endpoint);
    const clientName = typeof flags.name === 'string' ? flags.name : 'Tingdong Agent';
    const { credentials, e2ee_dropped: e2eeDropped } = await connectWithDeviceFlow({
      store,
      endpoint,
      clientName,
      onPrompt(auth, { verificationUri: uri }) {
        process.stderr.write('\nApprove Tingdong Agent on your iPhone or iPad:\n');
        process.stderr.write(`  Code: ${auth.user_code}\n`);
        process.stderr.write(`  Open: ${uri}\n\n`);
        process.stderr.write('Waiting for approval...\n');
      },
    });
    process.stdout.write(`${JSON.stringify({
      connected: true,
      endpoint: credentials.endpoint,
      client_name: credentials.client_name,
      config_path: store.filePath,
      ...(e2eeDropped ? {
        e2ee_paired: false,
        note: 'The previous E2EE inbox key was dropped: this is a new connection and it cannot be confirmed to be the same account. Run `tingdong-agent pair-e2e` again.',
      } : {}),
    }, null, 2)}\n`);
    return;
  }

  if (cmd === 'status') {
    let creds = null;
    let problem = null;
    let endpoint = PINNED_ORIGIN;
    try {
      creds = store.read();
      endpoint = storedEndpoint(creds);
    } catch (err) {
      problem = err instanceof Error ? err.message : String(err);
    }
    const localBin = detectLocalHelper();
    const pub = creds?.e2ee?.publicKeyB64Url || null;
    let fingerprint = null;
    try {
      fingerprint = pub ? publicKeyFingerprint(pub) : null;
    } catch {
      fingerprint = null;
    }
    process.stdout.write(`${JSON.stringify({
      version: VERSION,
      local_helper: localBin,
      remote_connected: Boolean(creds?.access_token) && !problem,
      endpoint,
      client_name: creds?.client_name || null,
      e2ee_paired: Boolean(pub),
      e2ee_public_key: pub,
      e2ee_fingerprint: fingerprint,
      updated_at: creds?.updated_at || null,
      config_path: store.filePath,
      ...(problem ? { error: problem } : {}),
    }, null, 2)}\n`);
    return;
  }

  if (cmd === 'tools') {
    const tools = await listTools({ store });
    process.stdout.write(`${JSON.stringify({ tools }, null, 2)}\n`);
    return;
  }

  if (cmd === 'call') {
    const name = positional[1];
    if (!name) {
      throw new Error('Usage: tingdong-agent call <tool> [json-args]');
    }
    const rawArgs = positional[2] || '{}';
    let args;
    try {
      args = JSON.parse(rawArgs);
    } catch (err) {
      throw new Error(`Invalid JSON arguments: ${err.message}`);
    }
    const result = await callTool({ store, name, args });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (cmd === 'serve') {
    let hasToken = false;
    try {
      hasToken = Boolean(store.read()?.access_token);
    } catch {
      hasToken = false; // corrupt credentials: remote calls will report it
    }
    const wantLocal = Boolean(flags.local) || (!flags.remote && !hasToken);
    if (wantLocal) {
      const localBin = detectLocalHelper();
      if (localBin) {
        if (!flags.local) {
          process.stderr.write(`tingdong-agent: not connected remotely; using the local Tingdong helper at ${localBin} (run \`tingdong-agent connect\` or pass --remote to change this).\n`);
        }
        spawnLocalHelper(localBin);
        return;
      }
      if (flags.local) {
        throw new Error('Local Tingdong desktop MCP helper not found. Install Tingdong from https://tingdong.app and enable Connect Your Agent (MCP) in Settings.');
      }
    }
    runStdioProxy({ store, serverVersion: VERSION });
    return;
  }

  if (cmd === 'pair-e2e') {
    const res = await registerInboxKey({ store, rotate: Boolean(flags.rotate) });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (cmd === 'inbox') {
    const limit = flags.limit ? Number(flags.limit) : 50;
    const ack = Boolean(flags.ack);
    const res = await pullInbox({ store, limit, ack });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (cmd === 'logout') {
    const res = await revokeAndLogout({ store });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  throw new Error(`Unknown command: ${cmd}. Run \`tingdong-agent --help\`.`);
}

main().catch((err) => {
  process.stderr.write(`tingdong-agent error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
