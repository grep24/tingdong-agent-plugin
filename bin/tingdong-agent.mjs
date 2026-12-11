#!/usr/bin/env node
import {
  CredentialStore,
  DEFAULT_ENDPOINT,
  callTool,
  connectWithDeviceFlow,
  detectLocalHelper,
  listTools,
  pullInbox,
  registerInboxKey,
  revokeAndLogout,
  runStdioProxy,
  spawnLocalHelper,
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
  tingdong-agent connect [--name "Grok Bot"] [--endpoint https://mcp.tingdong.app]
      Connect via OAuth 2.1 Device Authorization Flow (RFC 8628) and save 0600 credentials.

  tingdong-agent status
      Show local desktop helper detection, remote connection state, and E2EE Inbox pairing.

  tingdong-agent tools
      List available read-only MCP tools.

  tingdong-agent call <tool> ['{"limit":10}']
      Call a Tingdong MCP tool (list_memories, search_memories, get_memory, get_transcript, list_todos).

  tingdong-agent serve [--local] [--remote]
      Run as a newline-delimited stdio MCP server (2025-11-25 / 2026-07-28).
      With --local, execs the local Mac/Windows tingdong-mcp binary if installed.

  tingdong-agent pair-e2e [--rotate]
      Generate an X25519 key pair (0600 local) and register its public key for the E2EE Agent Inbox.

  tingdong-agent inbox [--limit 50] [--ack]
      Pull and locally decrypt E2EE Agent Inbox items (optionally acknowledging delivery).

  tingdong-agent logout
      Revoke the remote token and delete local credentials.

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
    const endpoint = typeof flags.endpoint === 'string' ? flags.endpoint : DEFAULT_ENDPOINT;
    const clientName = typeof flags.name === 'string' ? flags.name : 'Tingdong Agent';
    const { credentials } = await connectWithDeviceFlow({
      store,
      endpoint,
      clientName,
      onPrompt(auth) {
        const uri = auth.verification_uri_complete || auth.verification_uri || `${endpoint}/device`;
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
    }, null, 2)}\n`);
    return;
  }

  if (cmd === 'status') {
    const creds = store.read();
    const localBin = detectLocalHelper();
    process.stdout.write(`${JSON.stringify({
      version: VERSION,
      local_helper: localBin,
      remote_connected: Boolean(creds?.access_token),
      endpoint: creds?.endpoint || DEFAULT_ENDPOINT,
      client_name: creds?.client_name || null,
      e2ee_paired: Boolean(creds?.e2ee?.publicKeyB64Url),
      e2ee_public_key: creds?.e2ee?.publicKeyB64Url || null,
      updated_at: creds?.updated_at || null,
      config_path: store.filePath,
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
    const wantLocal = Boolean(flags.local) || (!flags.remote && !store.read()?.access_token);
    if (wantLocal) {
      const localBin = detectLocalHelper();
      if (localBin) {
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
