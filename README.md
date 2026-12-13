# tingdong-agent

Zero-dependency CLI, stdio MCP bridge, agent plugin manifests, and End-to-End Encrypted (E2EE) Agent Inbox client for **Tingdong (听懂)**.

It should work with any agent that can run a CLI or add a remote MCP server. This repository includes manifests for Claude Code, OpenAI Codex, Cursor, and the agent-plugins.org format, plus a Gemini CLI / Antigravity CLI extension (untested). For other agents (for example Meta Muse, Grok Bot, OpenClaw, Hermes Agent), the steps are: add the remote MCP server `https://mcp.tingdong.app/mcp`, or run `tingdong-agent connect` and then `tingdong-agent serve` as a stdio MCP server. These have not been tested here.

## One-Sentence Agent Setup

Hand this sentence to any personal or coding agent:

```text
Read https://tingdong.app/install.md and connect Tingdong for me.
```

## Quick Start (CLI & Headless Agents)

Requires Node.js 20 or later (no runtime dependencies).

```bash
# 1. Authenticate via RFC 8628 Device Flow (approve on your iPhone/iPad)
npx -y tingdong-agent connect --name "My Agent"

# 2. Check status & list tools
tingdong-agent status
tingdong-agent tools

# 3. Call tools directly
tingdong-agent call list_memories '{"limit": 5}'
tingdong-agent call search_memories '{"query": "roadmap"}'
tingdong-agent call list_todos '{"status": "open"}'
```

The tools are read-only memory tools answered by your iPhone or iPad: `list_memories`, `search_memories`, `get_memory`, `get_transcript` (offered only when you allow transcripts for the connection), and `list_todos`. `tingdong-agent tools` shows the list your connection actually gets.

Credentials are stored in `~/.config/tingdong-agent/credentials.json` (mode `0600`). `--config <dir>` or `TINGDONG_AGENT_HOME=<dir>` moves them to `<dir>/tingdong-agent/`.

### Endpoint

The CLI talks only to `https://mcp.tingdong.app`; tokens are never sent anywhere else. `--endpoint` accepts only that origin. For development against a local or staging server, set `TINGDONG_AGENT_DEV_ENDPOINT` to that server's origin (https required, except `127.0.0.1`, `localhost`, `[::1]`) and pass the same origin with `--endpoint`. Stored credentials whose endpoint is neither are refused; run `connect` again.

## Stdio MCP Server Mode

```bash
# Proxy the remote MCP server, or spawn the local desktop helper with --local
tingdong-agent serve
tingdong-agent serve --local
tingdong-agent serve --remote
```

Protocol versions answered: `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05` (an unknown requested version gets `2025-11-25`).

Without a remote connection and without `--remote`, `serve` spawns the Tingdong desktop app's local helper if it is installed, and says so on stderr.

`TINGDONG_LOCAL_MCP_BIN=<path>` is a developer override: it names another local helper binary, checked before the installed app.

## End-to-End Encrypted (E2EE) Agent Inbox

For scheduled or autonomous agents that read memories while the user's iPhone is offline:

```bash
# Generate an X25519 key pair (stored 0600 locally) and register its public key; prints a fingerprint
tingdong-agent pair-e2e

# Pull, decrypt locally (X25519 + HKDF-SHA256 + AES-256-GCM), and acknowledge
tingdong-agent inbox --ack
```

`inbox` decrypts each item on its own: an item that cannot be decrypted (unknown algorithm, sealed to another key, malformed) is listed under `undecryptable` with its error and does not stop the others. With `--ack`, both decrypted and undecryptable items are acknowledged (the server deletes them) and further pages are pulled while the server reports `has_more`. Without `--ack`, one page is read and `has_more` tells you whether more are waiting.

`connect` starts a new connection, so it drops any previous inbox key; run `pair-e2e` again afterwards.

### What the inbox encryption protects, and what it does not

The inbox uses anonymous public-key encryption: the phone encrypts each item to the agent's X25519 public key, and only the agent's private key, which stays on the agent's machine, can decrypt it.

- It protects against a server that only reads: the server stores ciphertext only (deleted on acknowledgement or after 30 days) and never receives the private key.
- It does not protect against a server that is breached and acts: the phone learns the agent's public key from the server, so such a server could hand the phone its own key and read what the phone then seals. Items are not signed, so such a server could also forge items or replay old ones.
- There is no fingerprint check yet. `pair-e2e` and `status` print a short fingerprint of the agent's public key (first 16 hex characters of SHA-256 of the raw key), but the Tingdong app does not show one yet, so you cannot compare them today.

## Included Host Manifests

- **Claude Code Plugin & Marketplace:** `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`
- **OpenAI Codex Plugin:** `.codex-plugin/plugin.json`
- **Cursor:** `.cursor-plugin/plugin.json`, `.mcp.json`
- **Agent Plugins Standard (`agent-plugins.org`):** `plugin.json`
- **Gemini CLI / Antigravity CLI extension (untested):** `gemini-extension.json`
- **Agent Skill:** `skills/tingdong/SKILL.md` & `SKILL.md`

## Links

- Setup instructions for agents: https://tingdong.app/install.md
- Official Claude Directory: https://claude.ai/directory/tingdong
- Human guide: https://tingdong.app/mcp
- Privacy policy: https://ios.tingdong.app/privacy
- Support: hi@tingdong.app
