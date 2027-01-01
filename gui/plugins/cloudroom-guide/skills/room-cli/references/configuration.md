# Configuration and skill management

## Environment Setup And Teardown Scripts

- To make a repo work with cloudroom worktrees, run `room-cli guide environments`. It
  documents the repo-level `.room-env-setup.sh` and `.room-env-teardown.sh` hooks,
  and the `.worktreeinclude` file.
- A new worktree checks out tracked files only. Commit a `.worktreeinclude`
  file at the repo root to list untracked files, such as `.env`, that cloudroom must
  copy from the source checkout. It uses gitignore pattern syntax. cloudroom copies
  the matches before it runs `.room-env-setup.sh`.
- Hooks run as committed on the environment's base branch, read from Git at its
  first setup. cloudroom never runs the copy in the folder, so editing or
  adding a hook in a worktree changes nothing until it is committed to the base
  branch, and then only for new environments.

- Hooks require ownership confirmed by successful provider creation. Attached
  checkout and personal-workspace paths skip both hooks. Server restart resumes
  the saved hook operation; cleanup waits for daemon-confirmed termination
  after a transport failure and retries while the daemon is unreachable.

- Missing default environment plugins cause creation to fail before a thread is
  inserted. Enable the plugin or explicitly select another environment.
- Host-dependent environment preflight requires a connected machine. Directory
  switching creates a core-owned attachment without claiming plugin provenance.

## App settings

- Read `references/app-settings.md` for every general key, experiment, default,
  and effect.
- Use `room-cli settings show` and `room-cli settings ai-services` for current values.
- Use `room-cli settings general <key> <value>` or
  `room-cli settings experiment <key> <value>` for updates.
- Use `room-cli settings keyboard list`, `set`, and `reset` for shortcut overrides.
- Use `room-cli settings usage [--machine <id-or-name>]` for provider limits.
  `--host` is an alias for `--machine`.
- Use `room-cli settings version [--force]` for release information.
- Use `room-cli settings reload` to reload Cloudroom-managed configuration. It
  also lists provider models again, as after a CLI upgrade in a terminal.
- These commands support `--json`.

## Agent Instructions

- To set defaults for Local threads across projects, add `AGENTS.md` to the
  Cloudroom data directory. The packaged app uses `~/.gui-cloudroom/AGENTS.md`
  by default.
- For repo-specific instructions in Local threads, add `.cloudroom/AGENTS.md`
  at the workspace root. Cloudroom uses `.bb/AGENTS.md` only if that file is
  missing. Track the file with git so fresh managed worktrees include it.
- When a Local thread starts a provider session, Cloudroom appends user
  instructions first, then workspace instructions, to the system prompt.
- Only the plural `AGENTS.md` is read, only from those exact locations (no
  parent-directory walk); an empty file is ignored. Run
  `room-cli guide agent-configuration` for details (it also covers Local project
  skills in `.cloudroom/skills/` or `.bb/skills/`).
- For Cloud threads, including shared-sandbox children, Cloudroom skips
  `<dataDir>/AGENTS.md` and the workspace instructions and skills in
  `.cloudroom/` and `.bb/`. Commit the harness's own files at the repo
  root: Claude Code reads `CLAUDE.md` and `.claude/skills/<name>/SKILL.md`;
  Codex reads `AGENTS.md` and `.agents/skills/<name>/SKILL.md`. Put
  `@AGENTS.md` in `CLAUDE.md` to share one file.
- Claude Code and Codex read rules only at startup, and in a fresh sandbox the
  agent can start before the project copy lands. Run `room-cli files wait`,
  then read any rule files it says arrived late. Run it before starting a
  shared-sandbox child too.

## Skills

- Use `room-cli skill list` to inspect installed and discovered skills. It defaults to
  `ROOM_PROJECT_ID`, then the personal project; pass `--project` or
  `--environment` to select another workspace.
- Copy the opaque ID from `room-cli skill list`, then use `room-cli skill show <skill-id>`
  or `room-cli skill files <skill-id>` to read that exact skill.
- `room-cli skill show <skill-id> --json` returns the revision. Pass that revision,
  plus `--file`, to `room-cli skill update <skill-id>`. Use update or delete only when
  the list says editable.
- `room-cli skill share <name>` shares one of the user's own one-file skills with
  their team. Later edits to that file reach the team by themselves.
  `room-cli skill unshare <name>` stops it, and `room-cli skill team` lists what the
  team shares. Share only a skill the user named: every teammate can read it.
  Adding a teammate's skill takes the user's click in the app, under
  Skills > From your team.
- Use `room-cli skill search [query]` for live skills.sh results from publishers
  Cloudroom trusts. With no query it lists what is trending. The page defaults
  to zero, and the page size defaults to 24. The `ranking` field names the
  selected leaderboard.
- Add skills with `room-cli skill install`, not `npx skills add`: it refuses known
  fakes that install malware.
- In JSON, `installs` is the ranking-window count. `lifetimeInstalls` is the
  resolved lifetime count or `null`. Resolution covers at most 48 rows and can
  fail at any page size. Human output prints `—` for an unresolved lifetime
  count.
- Inspect metadata and the bounded file preview with
  `room-cli skill registry detail <registry-skill-id>`.
  Install with `room-cli skill install <registry-skill-id>`; never infer an install
  source from a display name.
- `room-cli skill install-cli-skills` copies Cloudroom's built-in CLI skills into a machine's
  global agent skill roots (`~/.agents/skills` and `~/.claude/skills`) so agents
  outside cloudroom can drive it. It targets every connected machine unless you pass
  the repeatable `--machine <id-or-name>`, and reports each machine's outcome.
  Settings → Skills has the same action; it confirms first, and asks which
  machines only when more than one is enrolled.
- `room-cli skill cli-skills-status` reports per machine whether the installed copy is
  `installed`, `outdated`, `missing`, or `unknown` (disconnected or unreachable).

## Cloudroom guide instructions and skills

Settings → Prompts → Cloudroom guide controls the three bundled skills. All
settings default to true. Use
`room-cli plugin config cloudroom-guide set <key> true|false` with `skills`
(the master skill switch), `roomCli`, `pluginAuthoring`, or `skillCreator`.
Disabling the plugin removes its skills. Changes apply when
agent configuration is next assembled; independently installed copies remain
available through their own sources.

## Cloudroom source runtime preparation

In the Cloudroom repository, add `--dryrun` to `pnpm start` or `pnpm start:worktree`
to run Turbo preparation, print resolved paths/ports and exit. The dry run uses
the same dotenv settings and runtime policy as normal startup. It does not start
services, migrate instance data or require ports to be free, but still writes
build outputs and may repair native modules. Install dependencies beforehand.
Preparation writes the checkout's build outputs; use a separate staging checkout
to warm Turbo while a live instance serves its existing files, then prepare the
stable serving checkout before launch. See `docs/debugging-and-qa.md` and
`room-cli guide environments`. These source-maintenance commands are separate from
installed `room-cli` commands and `.room-env-setup.sh`.

## Machine access and isolated data

Machine access `machineServerUrl` is the URL reachable by machines; unset uses
`ROOM_EXTERNAL_URL`. `defaultMachineAccess` selects an access provider; unset
uses the first registered access provider, or direct when none are registered.
Inspect effective values
with `room-cli settings show --json` and change them with `room-cli settings general`.
`ROOM_DATA_DIR` selects isolated enrollment state. Local machine lifecycle commands
treat it as an ownership assertion and refuse the default BB installation; see
thread-creation.md and docs/configuration.md for the directory constraints.

Machine enrollment v2 stores private `serverHeaders` in machine `config.json`.
The host daemon reads them from that file for all server requests; they never
pass through a process environment. Do not print these headers; they can contain access tokens.

## Machine environment

Repository setup receives freshly resolved machine variables on each dispatch,
including recovery. Values are sent transiently to the setup process and are
not stored in provisioning requests. Existing attached paths skip setup.

Use `room-cli machine env list --json` for variables and built-in gh health.
`room-cli machine env set NAME [--note text] --json` reads the value from
stdin and removes one trailing newline; never pass secrets in argv. Runtime
output is forwarded as-is, so commands and providers can print contributed
values. `room-cli machine env unset NAME --json` removes an override. All values are
encrypted in the database and omitted from settings responses.

These settings apply globally to enrolled machines, excluding local hosts. The
server synchronizes them into the daemon environment on connection and settings
changes, so background commands and new child processes inherit them. Removing
an override restores the original daemon value. User values override built-ins;
agent-provider entries override host values. Environment synchronization does
not restart cached provider runtimes; they retain their launch environment until
recreated. Reopen existing terminals after a change. The server gh login provides GitHub Git/gh authentication and commit
identity by default; a user GH_TOKEN replaces it. See Settings → Machines →
Machine environment, and `room-cli machine env list` for builtInGit readiness.

Plugin host calls start immediately using the current environment while any calls
are active in that plugin worker. Changed or removed machine variables take
effect on the next call after all active calls finish. Continuous overlapping
calls can keep the previous values until the worker becomes idle.

Plugin commands use `plugin:<plugin-id>/<command-id>` as their stable binding
ID. For example: `room-cli settings keyboard set plugin:example/open-issue Mod+Shift+I`.
`room-cli settings keyboard reset plugin:example/open-issue` restores the plugin's
default; `set ... disabled` explicitly unbinds it. The SDK supports the same IDs
through `system.updateKeyboardSettings` and `system.config`.
Overrides survive plugin disable/re-enable and reload. Every active plugin
command appears in Keyboard Settings; commands without defaults start unbound.
Conflicting plugin defaults stay unbound and display the conflicting command.
The UI offers Replace binding or Cancel when assigning an occupied shortcut.
`keyboard list` includes all saved overrides and core effective bindings;
plugin defaults and availability are resolved in each app window, where the
plugin frontend runs. CLI/SDK callers should clear conflicting explicit
bindings in the same update; plugin defaults yield to explicit bindings.

## Shell and environment variables

Cloudroom supplies `ROOM_SERVER_URL`, `ROOM_HOST_DAEMON_PORT`, `ROOM_CLI`, `ROOM_DATA_DIR`, and thread context to Local agents and thread-scoped terminals automatically. Machine-only and environment-only terminals have no current thread. `room-cli` ignores the corresponding `BB_*` settings. Use `ROOM_*` overrides only for an intentional target change; never reuse thread IDs from another instance. `"$ROOM_CLI"` selects the current runtime's executable directly in a POSIX shell.

On Windows, `ROOM_CLI_CMD` names the `.cmd` fallback when it is bundled. If PowerShell cannot run the `.ps1` launcher, invoke `& $env:ROOM_CLI_CMD`.

Examples here use POSIX shell syntax. On Windows the agent shell is usually PowerShell: run bare `room-cli`, read an environment variable as `$env:NAME` (`"$env:ROOM_THREAD_ID"`), separate commands with `;` instead of `&&`, and continue a line with a backtick instead of a backslash. The Windows `room-cli.cmd` launcher keeps only the first line of a `--prompt` argument. For a multiline prompt to `thread spawn`, `thread fork`, or `loop create|update`, save it as a UTF-8 file and pass `--prompt-file PATH`. Long arguments fail (around 8 KB in PowerShell), so send a long `thread tell` message with `--message-file PATH`. On Windows, save the message as a UTF-8 file first: PowerShell 5.1 pipes turn non-ASCII text into `?`. In POSIX shells and Git Bash, `--message-file -` reads stdin.
