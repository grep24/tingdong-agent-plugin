# tingdong-agent

Zero-dependency CLI, stdio MCP bridge, multi-host Agent plugin, and End-to-End Encrypted (E2EE) Agent Inbox client for **Tingdong (听懂)**.

Works with **Claude**, **Claude Code**, **ChatGPT**, **OpenAI Codex**, **Grok / Grok Bot**, **Meta Muse**, **Gemini CLI**, **Cursor**, **OpenClaw**, and **Hermes Agent**.

## One-Sentence Agent Setup

Hand this sentence to any personal or coding agent:

```text
Read https://tingdong.app/install.md and connect Tingdong for me.
```

## Quick Start (CLI & Headless Agents)

Requires Node.js 18.18+ (zero external runtime dependencies).

```bash
# 1. Authenticate via RFC 8628 Device Flow (approves on your iPhone/iPad)
npx -y tingdong-agent connect --name "Grok Bot"

# 2. Check status & list read-only tools
tingdong-agent status
tingdong-agent tools

# 3. Call tools directly
tingdong-agent call list_memories '{"limit": 5}'
tingdong-agent call search_memories '{"query": "roadmap"}'
tingdong-agent call list_todos '{"status": "open"}'
```

## Stdio MCP Server Mode

```bash
# Proxy remote iPhone/iPad MCP (or local desktop helper with --local)
tingdong-agent serve
tingdong-agent serve --local
```

## End-to-End Encrypted (E2EE) Agent Inbox

For scheduled routines or autonomous agents (such as Grok Bot routines, OpenClaw, or Hermes) that read memories even when the user's iPhone is offline:

```bash
# Generate X25519 key pair (0600 local) and register public key
tingdong-agent pair-e2e

# Pull, decrypt locally (X25519 + HKDF-SHA256 + AES-256-GCM), and acknowledge
tingdong-agent inbox --ack
```

Tingdong's server stores only opaque ciphertext envelopes (30-day TTL) and never holds decryption keys or plaintext memory content.

## Included Host Manifests

- **Claude Code Plugin & Marketplace:** `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`
- **OpenAI Codex Plugin:** `.codex-plugin/plugin.json`
- **Agent Plugins Standard (`agent-plugins.org`):** `plugin.json`
- **Gemini CLI Extension:** `gemini-extension.json`
- **Agent Skill:** `skills/tingdong/SKILL.md` & `SKILL.md`

## Links

- Setup instructions for agents: https://tingdong.app/install.md
- Official Claude Directory: https://claude.ai/plugins/id/plugin_017nxJD9R9b352E8jdoiCPRP
- Human guide: https://tingdong.app/mcp
- Privacy policy: https://ios.tingdong.app/privacy
- Support: hi@tingdong.app
