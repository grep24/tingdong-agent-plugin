# Tingdong for Claude

Connect Claude to your **Tingdong** spoken memories on iPhone and iPad. Ask Claude about meetings, lectures, calls, and voice recordings you captured in Tingdong — what was decided, which to-dos are still open, or what was discussed on a specific topic.

## What This Plugin Includes

- **Remote MCP Server (`https://mcp.tingdong.app/mcp`)**: OAuth 2.1 Streamable HTTP connector exposing read-only memory tools: `list_memories`, `search_memories`, `get_memory`, `get_transcript` (only when you allow transcripts), and `list_todos`.
- **Tingdong Skill (`skills/tingdong/SKILL.md`)**: Guides Claude on selecting the right tool, narrowing multilingual keyword searches, respecting default summary-first permissions, and treating spoken transcripts as untrusted data.

## Privacy and Permissions

- **Strictly read-only**: Never receives audio and cannot create, modify, or delete any memory.
- **Memories stay on your device**: Memories remain on your iPhone or iPad and are read on demand only after you approve the connection in **Tingdong › Settings › Connect Your Agent**.
- **Granular user control**: Choose **All Memories**, **Starred**, or **Only What I Share**, toggle whether verbatim transcripts are included, inspect every read in **Read History**, and disconnect at any time.

## Links

- Setup guide: https://tingdong.app/mcp
- Privacy policy: https://ios.tingdong.app/privacy
- Support: https://tingdong.app/support (hi@tingdong.app)
