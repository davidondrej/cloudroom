---
kind: instruction
title: Cloudroom Guide — Agent Configuration
summary: User and workspace files that customize agent instructions and skills, and where Claude Code keeps MCP servers.
intent: Document the user and workspace files that shape agent behavior for threads.
editingNotes: Keep accurate against the server's agent-instructions reader and skill loader, and the Accounts plugin's src/profile.ts for MCP servers.
---
Agent configuration

cloudroom reads agent configuration from the app data dir and, for Local threads,
from a project's .cloudroom/ directory (the older .bb/ still works). These files
shape how agents behave in provider-backed threads. Cloud threads use each
harness's own project files instead (see Cloud threads below).

User instructions (<dataDir>/AGENTS.md):

  Add an AGENTS.md file to the cloudroom data dir (usually ~/.bb/AGENTS.md) to give
  every provider-backed thread across all projects default user-level
  instructions. cloudroom reads <dataDir>/AGENTS.md and appends its contents to the
  thread system prompt for all providers when a provider session starts.

Workspace instructions (.cloudroom/AGENTS.md, Local threads only):

  Add a .cloudroom/AGENTS.md file to a workspace to give every Local thread
  that runs there repo-specific instructions. cloudroom reads
  <workspace>/.cloudroom/AGENTS.md, or <workspace>/.bb/AGENTS.md when that is
  missing, and appends its contents to the thread system prompt for all
  providers, after any <dataDir>/AGENTS.md instructions, when a provider
  session starts. Track it with git so fresh managed worktrees include it.

  Only the plural AGENTS.md is read, only from the exact data-dir and
  workspace-root .cloudroom/ or .bb/ locations above (cloudroom does not walk
  parent directories), and an empty file is ignored. This is Cloudroom's own
  provider-agnostic instruction injection, separate from provider-native files
  such as CLAUDE.md or a repo-root AGENTS.md.

Skills (.cloudroom/skills/, Local threads only):

  A skill is a reusable instruction file that cloudroom injects into a thread and
  exposes to the agent as a slash command. Place Local project skills under
  .cloudroom/skills/<name>/SKILL.md (or the older .bb/skills/) in a workspace.
  Each SKILL.md has YAML frontmatter with `name` (lowercase, hyphenated,
  matching the directory) and `description`, followed by the instruction body.

  For Local threads, cloudroom resolves skills from three sources, in
  increasing precedence:

    plugin     Skills from enabled plugins, including the bundled Cloudroom guide.
    user       ~/.cloudroom/skills, shared by every Cloudroom on this computer.
    project    <workspace>/.cloudroom/skills, plus <workspace>/.bb/skills
               for folder names .cloudroom/skills lacks.

  A project skill overrides a user or plugin skill with the same name. Two
  skills with the same name within one source collide and are both dropped.

  Use `room-cli skill list` to inspect installed and discovered skills and copy the
  opaque skill ID. `room-cli skill show|files <skill-id>` reads that exact skill;
  `room-cli skill show <skill-id> --json` returns the revision required by `room-cli skill
  update <skill-id> --revision <sha256>`. `room-cli skill delete <skill-id>` and
  update are restricted to editable, user-owned skills. These workspace-scoped
  commands default to `ROOM_PROJECT_ID`, then the personal project; pass
  `--project` or `--environment` when a different workspace is required.

  Use `room-cli skill search` to browse skills.sh, `room-cli skill registry detail
  <registry-skill-id>` to inspect metadata and the bounded file preview, and
  `room-cli skill install <registry-skill-id>` to install that canonical registry
  identity into cloudroom user skills. Registry commands are server-wide and do not
  accept workspace selectors.

  Use `room-cli skill install-cli-skills` to copy Cloudroom's built-in CLI skills into a
  machine's global agent skill roots (`~/.agents/skills` and
  `~/.claude/skills`) so agents running outside cloudroom can drive it. It installs on
  every connected machine unless you pass `--machine <id-or-name>`, which is
  repeatable. Settings → Skills exposes the same action; it asks which machines
  only when more than one is enrolled. Machines install independently, so the
  command reports each machine's outcome and exits non-zero if any failed. The
  install replaces a previously installed copy of the same skill and leaves
  other skills alone. `room-cli skill cli-skills-status` reports whether each machine
  is installed, out of date, missing, or unknown (disconnected or unreachable);
  the settings row shows the same as a badge.

  Use the skill-creator skill to author and iterate on skills.

Cloud threads (shared-sandbox children too):

  Cloud threads never read a workspace's .cloudroom/ or .bb/ files. Each
  harness reads its own project files from the sandbox checkout instead:

    Claude Code   Rules in CLAUDE.md (or .claude/CLAUDE.md).
                  Skills in .claude/skills/<name>/SKILL.md.
    Codex         Rules in AGENTS.md. Skills in .agents/skills/<name>/SKILL.md.

  Other harnesses use their own native files. Commit these shared files at the
  repo root. Keep CLAUDE.local.md personal: it is usually gitignored, so Cloud
  may never get it. To share one AGENTS.md with Claude Code, add the line
  @AGENTS.md to CLAUDE.md. A shared-sandbox child
  (`room-cli thread spawn --shared-sandbox`) starts in its parent's folder and
  reads the same files. Claude Code and Codex read rules only when they start,
  and in a fresh sandbox the agent can start before the project copy lands.
  Run `room-cli files wait`, then read any rule files it says arrived late. Run
  it before starting a shared-sandbox child too.

Claude Code MCP servers (Local threads on this computer):

  An account added with a full sign-in has its own Claude folder.
  Local threads on it get CLAUDE_CONFIG_DIR set to that folder.
  Use $CLAUDE_CONFIG_DIR as-is.
  Never build that path yourself.
  `claude mcp add -s user` run there saves the server to that account only.
  Always use `-s user`: threads without Full access load no other scope.
  To sign that account in to an MCP server, the user runs `claude` with that exact CLAUDE_CONFIG_DIR, then `/mcp`.
  Sign in again gives the account a new folder.
  Servers and sign-ins added only in the old one are lost.

  The computer's own login and one-year-token accounts have no folder.
  They use this computer's own Claude config.
  Its servers reach every account before that account's next Local turn.
  Its version wins a name clash.
  It is ~/.claude.json unless Cloudroom itself runs with a CLAUDE_CONFIG_DIR.
  With the default config, add a server for every account with `env -u CLAUDE_CONFIG_DIR claude mcp add -s user …`.

  Other computers (SSH, paired) use their own Claude config.

Cloudroom guide plugin:

  The enabled-by-default Cloudroom guide plugin owns the room-cli,
  plugin-authoring, and skill-creator skills. Settings → Prompts → Cloudroom
  guide exposes a master skills switch and one switch per skill. All default to
  true. Use:

    room-cli plugin config cloudroom-guide set skills false
    room-cli plugin config cloudroom-guide set roomCli false
    room-cli plugin config cloudroom-guide set pluginAuthoring false
    room-cli plugin config cloudroom-guide set skillCreator false

  Changes apply when agent configuration is next assembled. They do not erase
  existing conversation text or disable independently installed copies.

Connect agent instructions:

  Settings → Installed plugins → Connect → Tell agents about remote access
  controls the message telling remotely used agents to expose public server
  links. It defaults to true and still requires active/recent remote usage.
  Use `room-cli plugin config connect set sendRemoteInstructions false` to turn it
  off. Port sharing remains available.
