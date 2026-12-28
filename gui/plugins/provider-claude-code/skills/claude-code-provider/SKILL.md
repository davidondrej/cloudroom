---
name: claude-code-provider
description: "Configure or troubleshoot Claude Code in Cloudroom: provider settings, session behavior, and MCP servers that need sign-in."
---

# Claude Code provider

Read settings with `room-cli plugin config provider-claude-code`; change a declared key
with `room-cli plugin config provider-claude-code set <key> <value>`.

- `chromeEnabled` defaults to `false`. It starts Claude Code with `--chrome` for
  Claude in Chrome tools. The host needs the extension and a claude.ai login.
  A change restarts the thread's Claude process before its next turn, preserving
  context.
- `subagentsDisabled` defaults to `true`. Claude Code then starts without its
  native `Agent` tool, so the model sees neither it nor the custom subagents in
  `~/.claude/agents`; delegate with `room-cli thread spawn`. Set it to `false` to
  use them. A change restarts the thread's Claude process before its next turn,
  preserving context.
- `claudeAiConnectorsEnabled` defaults to `false`. Claude Code then skips the
  connectors from the user's claude.ai account (Gmail, Drive, and others). A
  change applies to new Claude sessions.
- An MCP server needs sign-in? Tell the user to run `claude` in this thread's folder on
  the computer it runs on, with this thread's exact `CLAUDE_CONFIG_DIR` (if set), then
  `/mcp` and send the next message.
- Structured plan, message editing, and compaction are supported through the
  corresponding `room-cli thread` commands. Unlisted model IDs are accepted by the
  provider; verify actual availability on the target host.

Inspect the thread and provider state after a change; do not restart unrelated
threads or change settings merely to answer a question.
